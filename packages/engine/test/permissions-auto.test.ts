import type { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, RequestPermissionResponse, SessionUpdate } from "@agentclientprotocol/sdk";
import { DECIDED_BY_META_KEY, type Permissions, type PermissionsRefusal, PermissionsRefusalSchema, publicKeyOf, type SessionRecord, ULTRACODE } from "@aaroncx/protocol";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";
import { DeviceStore } from "../src/devices.ts";
import { asksAgain, PermissionsRefusedError, permissionsJudge, SENDER_MAY_NOT, STOPS_ASKING, type WhatAsks, whyItAsks } from "../src/permissions.ts";
import { Projects } from "../src/projects.ts";
import { type BackendHooks, CannotDecideError, type SessionBackend, SessionManager, SessionWriteError, type SubmittedPrompt } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/** The end of an answer that was stopped, and nobody said what it had used. */
const STOPPED = { stopReason: "cancelled", turn: { backend: "claude-acp" } };

/**
 * The sessions in which the vendor decides by itself (decision record 0018): which can be one, that a vendor does it only in the
 * answer to a message that was signed for it, and every end of it. What the pinned Claude Code then does is in
 * packages/backends/test/vendor-auto.test.ts, and what holds for this word as for `skip` in permissions.test.ts.
 */

let cleanups: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
  cleanups = [];
});

const NONE = "still open";
const soon = (answer: Promise<RequestPermissionResponse>): Promise<unknown> => Promise.race([answer, Bun.sleep(30).then(() => NONE)]);
const key = () => publicKeyOf(generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey);

async function until(ready: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 1000; tries += 1) {
    if (ready()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A vendor's process: `permissions` is what it was started for. */
class Backend implements SessionBackend {
  turns: Array<{ text: string; end: (stopReason?: PromptResponse["stopReason"]) => void }> = [];
  closed = false;
  cancels = 0;
  /** Whether it stops at a cancel. */
  obeys = true;
  /** What a message waits for in it before it leaves. */
  beforeIt: () => Promise<unknown> | undefined = () => undefined;
  readonly permissions: Permissions | undefined;
  constructor(readonly record: SessionRecord, readonly hooks: BackendHooks) {
    this.permissions = record.permissions;
  }
  setSessionMode = async (): Promise<undefined> => {};
  async prompt({ prompt }: PromptRequest, beforeSend: () => void): Promise<PromptResponse> {
    await this.beforeIt();
    beforeSend();
    const text = prompt[0]?.type === "text" ? prompt[0].text : "";
    return await new Promise((resolve, reject) => {
      this.turns.push({ text, end: (stopReason = "end_turn") => resolve({ stopReason }) });
      this.break = () => reject(new Error("the connection closed"));
    });
  }
  private break = () => {};
  async cancel(): Promise<void> {
    this.cancels += 1;
    if (this.obeys) {
      this.turns.at(-1)?.end("cancelled");
    }
  }
  async close(): Promise<void> {
    this.closed = true;
    this.break();
  }
  ask(id = "asked"): Promise<RequestPermissionResponse> {
    return this.hooks.requestPermission({
      sessionId: "vendor",
      toolCall: { toolCallId: id, name: "Bash", kind: "execute", title: "touch x", rawInput: { command: "touch x" } },
      options: [
        { optionId: "yes", name: "Yes", kind: "allow_once" },
        { optionId: "no", name: "No", kind: "reject_once" },
      ],
    });
  }
  update(update: SessionUpdate): void {
    this.hooks.onUpdate({ sessionId: "vendor", update });
  }
}

interface World {
  /** Why the harness cannot decide, as the daemon knows it. */
  canDecide: true | PermissionsRefusal | undefined;
  /** What a start for a vendor that decides throws. */
  refuses?: (record: SessionRecord) => Error | undefined;
}

/** A session in the registered folder, a phone that may choose it, and the choice that the vendor decides. */
async function setup(chosen = true, options: Partial<ConstructorParameters<typeof SessionManager>[0]> = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-auto-")));
  cleanups.push(() => removeDir(root));
  const [home, repo] = [join(root, "home"), join(root, "repo")];
  for (const folder of [home, join(repo, ".git")]) {
    mkdirSync(folder, { recursive: true });
  }
  const world: World = { canDecide: true };
  const dbPath = join(home, "monad.db");
  const store = new SessionStore({ dbPath, index: false });
  const devices = new DeviceStore({ dbPath });
  const projects = new Projects(store, { env: { MONAD_HOME: home }, home: root });
  const backends: Backend[] = [];
  const manager = new SessionManager({
    store,
    idleEndMs: 0,
    env: { MONAD_HOME: home },
    createBackend: async (record, hooks) => {
      const refused = record.permissions === "auto" ? world.refuses?.(record) : undefined;
      if (refused) {
        throw refused;
      }
      hooks.setAgentSessionId(record.agentSessionId ?? `vendor-${backends.length}`);
      const backend = new Backend(record, hooks);
      backends.push(backend);
      return backend;
    },
    ...options,
  });
  manager.judgePermissions(permissionsJudge(projects, devices, () => world.canDecide));
  cleanups.push(async () => {
    await manager.shutdown();
    devices.close();
    store.close();
  });
  projects.add(repo);
  const pair = (name: string) => {
    const added = devices.add({ id: crypto.randomUUID(), name, keyKind: "secure-enclave", publicKey: key(), requestKey: key(), machineKeys: "keys", pairingId: crypto.randomUUID(), address: "https://machine.example.ts.net:7443" });
    devices.allow("auto", [added.id]);
    return added;
  };
  const phone = pair("Pocket");
  const { id } = await manager.create({ cwd: repo });
  const by1 = { deviceId: phone.id, name: phone.name };
  if (chosen) {
    expect(manager.setPermissions(id, "auto", by1)).toBe("changed");
  }
  let sent = 0;
  const message = (more: Partial<SubmittedPrompt> = {}): SubmittedPrompt => {
    sent += 1;
    return { promptId: `m-${sent}`, text: `say ${sent}`, deviceId: phone.id, signed: true, permissions: "auto", ...more };
  };
  const now = () => backends.at(-1) as Backend;
  const turns = () => backends.reduce((sum, { turns }) => sum + turns.length, 0);
  const turn = async (more: Partial<SubmittedPrompt> = {}) => {
    const before = turns();
    manager.submit(id, message(more));
    await until(() => turns() > before, "the turn");
    return now().turns.at(-1) as Backend["turns"][number];
  };
  const log = (kind: "permissions_changed" | "error" | "turn_ended" | "update" | "permission_resolved") => store.replayKinds(id, [kind]).map(({ payload }) => payload as Record<string, unknown>);
  return { root, repo, world, store, devices, projects, manager, backends, pair, phone, by1, id, message, now, turn, log, idle: () => until(() => !manager.inTurn(id), "the end of the turn") };
}

describe("what can decide by itself", () => {
  const PLAIN: WhatAsks = { mode: "interactive", backend: "claude-acp", trust: "trusted", registered: true, allowed: true, canDecide: true };

  test("a session of Claude Code's that could also have nothing ask, where the daemon says that its harness can", () => {
    expect(whyItAsks("auto", PLAIN)).toBeUndefined();
    const cases: Array<[PermissionsRefusal, Partial<WhatAsks>]> = [
      ["review", { mode: "review" }],
      ["fix", { mode: "fix" }],
      ["pull_request", { pullRequest: true }],
      ["chat", { origin: "chat", registered: false }],
      ["mixed", { backend: "mixed" }],
      ["own_copy", { origin: "copy" }],
      ["picked_folder", { origin: "folder" }],
      ["not_trusted", { trust: "untrusted" }],
      ["harness_cannot", { backend: "native:anthropic/claude-x" }],
      ["harness_cannot", { backend: "codex-acp" }],
      ["harness_cannot", { backend: "opencode-acp" }],
      ["changed_address", { canDecide: "changed_address" }],
      ["version_too_old", { canDecide: "version_too_old" }],
      ["model_cannot", { canDecide: "model_cannot" }],
      ["not_available", { canDecide: undefined }],
      ["not_registered", { registered: false }],
      ["allow_on_computer", { allowed: false }],
    ];
    for (const [reason, about] of cases) {
      expect([about, whyItAsks("auto", { ...PLAIN, ...about })]).toEqual([about, reason]);
      // Where it is not about the judge, nothing asks for the same reason or can.
      const judge = ["harness_cannot", "changed_address", "version_too_old", "model_cannot", "not_available"].includes(reason);
      expect([about, whyItAsks("skip", { ...PLAIN, ...about })]).toEqual([about, judge ? undefined : reason]);
    }
    expect(new Set(cases.map(([reason]) => reason))).toEqual(new Set(PermissionsRefusalSchema.options));
    // Nobody is sent to the computer for nothing.
    expect(whyItAsks("auto", { ...PLAIN, registered: false, allowed: false, canDecide: "changed_address" })).toBe("changed_address");
  });

  test("the phone that may have nothing ask may not choose this, nor the other way round", async () => {
    const s = await setup(false);
    expect([s.devices.may("auto", s.phone.id), s.devices.may("skip", s.phone.id)]).toEqual([true, false]);
    expect(() => s.manager.setPermissions(s.id, "skip", s.by1)).toThrow(new PermissionsRefusedError("allow_on_computer", "skip"));
    s.devices.allow("skip", [s.phone.id]);
    expect(s.devices.forbid("auto").map(({ id }) => id)).toEqual([s.phone.id]);
    expect(() => s.manager.setPermissions(s.id, "auto", s.by1)).toThrow(new PermissionsRefusedError("allow_on_computer", "auto"));
    expect(s.manager.setPermissions(s.id, "skip", s.by1)).toBe("changed");
    expect([new PermissionsRefusedError("allow_on_computer", "auto").message, new PermissionsRefusedError("allow_on_computer", "skip").message]).toEqual([
      "The computer does not allow this phone that yet. Type there once: monad permissions allow auto",
      "The computer does not allow this phone that yet. Type there once: monad permissions allow skip",
    ]);
    const audit = s.devices.auditLog().map(({ kind }) => kind);
    expect(audit).toEqual(expect.arrayContaining(["auto_allowed", "auto_forbidden", "skip_allowed"]));
    // Another key is another phone, and a revoked one loses both.
    s.devices.allow("auto", [s.phone.id]);
    s.devices.revoke(s.phone.id, "computer");
    expect([s.devices.mayNow("auto"), s.devices.mayNow("skip")]).toEqual([[], []]);
    const { db } = s.devices as unknown as { db: Database };
    expect([db.query("SELECT * FROM app_may_auto").all(), db.query("SELECT * FROM app_may_skip").all()]).toEqual([[], []]);
  });

  test("ultracode goes to the effort that it runs at, by the phone that chose, and stays where nothing asks", async () => {
    for (const [to, effort, changes] of [["auto", "xhigh", 1], ["skip", ULTRACODE, 0]] as const) {
      const { manager, store, devices, id, by1 } = await setup(false);
      devices.allow("skip", [by1.deviceId]);
      manager.setOptions(id, { backend: "claude-acp", model: "opus", effort: ULTRACODE });
      expect(manager.setPermissions(id, to, by1)).toBe("changed");
      expect(store.get(id)).toMatchObject({ model: "opus", effort });
      const said = store.replayKinds(id, ["options_changed"]).slice(1).map(({ payload }) => payload);
      expect(said).toEqual(changes === 0 ? [] : [{ backend: "claude-acp", model: "opus", effort, by: by1.name, deviceId: by1.deviceId }]);
    }
  });

  test("the log says as it begins what a person has to know", async () => {
    const s = await setup();
    expect(s.log("permissions_changed")).toEqual([
      { from: "ask", to: "auto", by: "Pocket", deviceId: s.phone.id, reason: "person", message: STOPS_ASKING.auto },
    ]);
    for (const said of ["Anthropic", "can be wrong", "no sandbox", "change files in the folder", "read any file of yours", "your own Claude settings allow", "refusals in one answer", "in the background", "stays", "can go on"]) {
      expect(STOPS_ASKING.auto).toContain(said);
    }
  });
});

describe("the vendor decides", () => {
  test("only in the answer to a message that was signed for it, and is gone with that", async () => {
    const s = await setup();
    expect(s.backends.map(({ permissions }) => permissions)).toEqual(["ask"]);
    const turn = await s.turn();
    // The one from before was opened to ask. A session in which nothing was said yet has nothing to load.
    expect([s.backends.map(({ permissions }) => permissions), s.backends[0]?.closed, s.now().record.agentSessionId]).toEqual([["ask", "auto"], true, undefined]);
    turn.end();
    await s.idle();
    expect([s.now().closed, s.manager.permissionsOf(s.id).permissions]).toEqual([true, "auto"]);
    const next = await s.turn();
    expect([s.now().permissions, s.now().record.agentSessionId]).toEqual(["auto", "vendor-1"]);
    next.end();
    await s.idle();
    expect(s.log("error")).toEqual([]);
  });

  test("and a message that waited goes to a vendor of its own, which starts once the last one is gone", async () => {
    const s = await setup();
    const turn = await s.turn();
    s.manager.submit(s.id, s.message());
    const gone = Promise.withResolvers<void>();
    const first = s.now();
    const close = first.close.bind(first);
    first.close = async () => {
      await gone.promise;
      await close();
    };
    turn.end();
    await Bun.sleep(20);
    expect(s.backends).toHaveLength(2);
    gone.resolve();
    await until(() => s.backends.length === 3 && s.now().turns.length === 1, "the next turn");
    expect(s.now().permissions).toBe("auto");
  });

  test("never where the message was signed for less, came without a signature, or from a phone that may not", async () => {
    const s = await setup();
    const refused = (more: Partial<SubmittedPrompt>) => {
      try {
        s.manager.submit(s.id, s.message(more));
        return "taken";
      } catch (error) {
        return error instanceof SessionWriteError ? error.code : error instanceof PermissionsRefusedError ? error.reason : error;
      }
    };
    expect([refused({ permissions: "ask" }), refused({ permissions: "skip" }), refused({ signed: false }), refused({ deviceId: "other" })]).toEqual([
      "permissions_changed", "permissions_changed", "permissions_changed", "allow_on_computer",
    ]);
    await expect(s.manager.prompt(s.id, { sessionId: s.id, prompt: [{ type: "text", text: "go" }] })).rejects.toThrow(
      `Claude decides by itself in this session, so it takes messages only from the phone. To go on here: monad permissions ask ${s.id}`,
    );
    expect(s.backends.map(({ permissions }) => permissions)).toEqual(["ask"]);
  });

  test("the words with a denial wait until the session asks, and the vendor asks then", async () => {
    const s = await setup();
    const turn = await s.turn();
    expect(s.manager.submit(s.id, s.message({ withDenial: true, text: "rather this" })).state).toBe("queued");
    turn.end();
    await s.idle();
    expect(s.log("error").map(({ message, heldFor }) => [message, heldFor])).toEqual([
      ["A message waits: Claude decides by itself in this session, and it was not signed for that by a phone that the computer allows it. It goes out once this session asks again. Or take it back and send it again. What was sent after it waits behind it.", "asking"],
    ]);
    expect(s.manager.askAgain(s.id)).toBe(true);
    await until(() => s.now().turns.length === 1, "the words");
    expect([s.now().permissions, s.now().turns[0]?.text]).toEqual(["ask", "rather this"]);
  });

  // Claude Code breaks its answer off after a plan that a person refused, where they are most likely to say what else to do.
  test("so do those after which the vendor breaks its answer off, whatever was sent before and after them", async () => {
    for (const before of [false, true]) {
      const s = await setup();
      const turn = await s.turn();
      const queued = [...(before ? ["before"] : []), "words", "after"];
      for (const text of queued) {
        s.manager.submit(s.id, s.message({ promptId: text, text, ...(text === "words" ? { withDenial: true } : {}) }));
      }
      turn.end("cancelled");
      await s.idle();
      const waits = () => [s.manager.queue(s.id).heldFor, s.manager.queue(s.id).prompts.map(({ promptId }) => promptId)];
      expect([waits(), s.log("error").map(({ promptId, heldFor }) => [promptId, heldFor])]).toEqual([["asking", queued], [["words", "asking"]]]);
      if (before) {
        // The next message that Claude may decide about sends what may go, in its order, and nobody is told of the same words again.
        s.manager.submit(s.id, s.message({ promptId: "last", text: "last" }));
        await until(() => s.now().turns.at(-1)?.text === "before", "the one before them");
        expect(s.now().permissions).toBe("auto");
        s.now().turns.at(-1)?.end();
        await s.idle();
        expect([waits(), s.log("error").length]).toEqual([["asking", ["words", "after", "last"]], 1]);
      }
      expect(s.manager.askAgain(s.id)).toBe(true);
      for (const text of before ? ["words", "after", "last"] : ["words", "after"]) {
        await until(() => s.now().turns.at(-1)?.text === text, text);
        expect(s.now().permissions).toBe("ask");
        s.now().turns.at(-1)?.end();
      }
      await s.idle();
    }
  });

  test("not where somebody stopped the answer or it failed: then all of it waits for a message, as in every session", async () => {
    for (const how of ["stopped", "failed"] as const) {
      const s = await setup();
      const turn = await s.turn();
      s.manager.submit(s.id, s.message({ promptId: "words", withDenial: true }));
      how === "stopped" ? await s.manager.cancel(s.id) : await s.now().close();
      turn.end("cancelled");
      await s.idle();
      expect([how, s.manager.queue(s.id)]).toMatchObject([how, { held: true, heldFor: "message", prompts: [{ promptId: "words" }] }]);
      expect(s.log("error").filter(({ heldFor }) => heldFor !== undefined)).toEqual([]);
    }
  });

  test("words that were sent just before somebody has the session ask go out, and the vendor asks then", async () => {
    const s = await setup();
    await s.turn();
    s.manager.submit(s.id, s.message({ promptId: "words", text: "words", withDenial: true }));
    expect(s.manager.askAgain(s.id)).toBe(true);
    await until(() => s.now().turns.at(-1)?.text === "words", "the words");
    expect(s.now().permissions).toBe("ask");
    s.now().turns.at(-1)?.end();
    await s.idle();
  });

  test("a question that it asks goes to a person, and the log says of every other call that Claude decided", async () => {
    const s = await setup();
    const turn = await s.turn();
    const asked = s.now().ask("asked");
    expect(await soon(asked)).toBe(NONE);
    const call = (toolCallId: string, status: "completed" | "failed" | "in_progress") => s.now().update({ sessionUpdate: "tool_call_update", toolCallId, status, _meta: { [DECIDED_BY_META_KEY]: "you", other: 1 } });
    for (const status of ["in_progress", "completed", "failed"] as const) {
      call("by-itself", status);
    }
    call("asked", "completed");
    turn.end();
    await s.idle();
    // Its own word for it, if it had one, counts for nothing.
    expect(s.log("update").map(({ update }) => (update as { _meta: unknown })._meta)).toEqual([
      { other: 1 }, { [DECIDED_BY_META_KEY]: "claude", other: 1 }, { [DECIDED_BY_META_KEY]: "claude", other: 1 }, { other: 1 },
    ]);
    // In a session that asks nobody says so.
    s.manager.askAgain(s.id);
    await s.turn({ permissions: "ask" });
    s.now().update({ sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" });
    expect(s.log("update").at(-1)).toEqual({ sessionId: "vendor", update: { sessionUpdate: "tool_call_update", toolCallId: "read", status: "completed" } });
  });
});

test("each vendor can ask which mode the one before said that it is in, and not one of another session", async () => {
  const s = await setup();
  const mode = (currentModeId: string) => s.now().update({ sessionUpdate: "current_mode_update", currentModeId });
  const first = await s.turn();
  const vendor = s.now();
  expect(vendor.hooks.lastVendorMode?.()).toBeUndefined();
  mode("auto");
  mode("plan");
  s.now().update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "current_mode_update" } });
  first.end();
  await s.idle();
  (await s.turn()).end();
  expect([s.now() === vendor, s.now().hooks.lastVendorMode?.()]).toEqual([false, "plan"]);
  const { id } = await s.manager.create({ cwd: s.repo });
  expect([id === s.id, s.store.lastVendorMode(id)]).toEqual([false, undefined]);
});

describe("a vendor that cannot", () => {
  test("is found out as it starts: the session asks, the log says why, and the message goes to one that asks", async () => {
    const s = await setup();
    s.world.refuses = () => new CannotDecideError("model", "it took acceptEdits");
    const turn = await s.turn();
    expect([s.now().permissions, s.manager.permissionsOf(s.id).permissions]).toEqual(["ask", "ask"]);
    expect(s.log("permissions_changed").at(-1)).toEqual({
      from: "auto", to: "ask", by: "monad", reason: "model", message: "This model has no automatic mode in Claude Code. This session asks again.",
    });
    expect(await soon(s.now().ask())).toBe(NONE);
    turn.end();
    await s.idle();
    expect([s.log("error"), s.log("turn_ended").length]).toEqual([[], 1]);
    // It was the person's own model, which they can change any time.
    expect(s.manager.whyNot(s.id, "auto", s.phone.id)).toBeUndefined();
  });

  test("a model that the session names is not offered again, and another one is", async () => {
    const s = await setup(false);
    s.manager.setOptions(s.id, { backend: "claude-acp", model: "small" });
    s.manager.setPermissions(s.id, "auto", s.by1);
    s.world.refuses = ({ model }) => (model === "small" ? new CannotDecideError("model", "it took acceptEdits") : undefined);
    (await s.turn()).end();
    await s.idle();
    expect(() => s.manager.setPermissions(s.id, "auto", s.by1)).toThrow(new PermissionsRefusedError("model_cannot", "auto"));
    s.manager.setOptions(s.id, { backend: "claude-acp", model: "large" });
    expect(s.manager.setPermissions(s.id, "auto", s.by1)).toBe("changed");
    // Back on the small one, the session asks at once, and an answer that runs on the large one goes on.
    const turn = await s.turn();
    s.manager.setOptions(s.id, { backend: "claude-acp", model: "small" });
    s.now().update({ sessionUpdate: "tool_call", toolCallId: "a", title: "t" });
    expect([s.manager.permissionsOf(s.id).permissions, s.now().cancels]).toEqual(["auto", 0]);
    turn.end();
    await s.idle();
    s.manager.recheckPermissions();
    expect(s.log("permissions_changed").at(-1)).toMatchObject({ to: "ask", reason: "model" });
  });

  test("nor is it, where the session names it as it rests: that ends it at once", async () => {
    const s = await setup(false);
    s.manager.setOptions(s.id, { backend: "claude-acp", model: "small" });
    s.manager.setPermissions(s.id, "auto", s.by1);
    s.world.refuses = ({ model }) => (model === "small" ? new CannotDecideError("model", "it took acceptEdits") : undefined);
    (await s.turn()).end();
    await s.idle();
    s.manager.setOptions(s.id, { backend: "claude-acp", model: "large" });
    s.manager.setPermissions(s.id, "auto", s.by1);
    s.manager.setOptions(s.id, { backend: "claude-acp", model: "small" });
    expect(s.log("permissions_changed").at(-1)).toMatchObject({ to: "ask", reason: "model" });
  });

  test("a vendor that did not do it for another reason says nothing of the model", async () => {
    const s = await setup(false);
    s.manager.setOptions(s.id, { backend: "claude-acp", model: "small" });
    s.manager.setPermissions(s.id, "auto", s.by1);
    s.world.refuses = () => new CannotDecideError("harness", "it reports default");
    (await s.turn()).end();
    await s.idle();
    expect([s.log("permissions_changed").at(-1)?.reason, s.manager.whyNot(s.id, "auto", s.phone.id)]).toEqual(["harness", undefined]);
  });

  test("is found out as the message leaves: nothing went out, and it goes to one that asks", async () => {
    const s = await setup();
    const { createBackend } = s.manager as unknown as { createBackend: (...args: unknown[]) => Promise<Backend> };
    (s.manager as unknown as { createBackend: unknown }).createBackend = async (...args: unknown[]) => {
      const backend = await createBackend(...args);
      if (backend.permissions === "auto") {
        backend.beforeIt = () => Promise.reject(new CannotDecideError("harness", "it reports default"));
      }
      return backend;
    };
    const turn = await s.turn();
    expect([s.now().permissions, s.backends.at(-2)?.closed, s.log("permissions_changed").at(-1)?.reason]).toEqual(["ask", true, "harness"]);
    turn.end();
    await s.idle();
    expect(s.log("error")).toEqual([]);
  });

  for (const [what, leaves] of [
    ["leaves the mode", (backend: Backend) => backend.hooks.onVendorModeChange("default")],
    ["says that its judge is not there", (backend: Backend) => backend.hooks.onNoJudgement?.()],
  ] as const) {
    test(`or ${what} in the middle: the answer is stopped, and the session asks`, async () => {
      const s = await setup();
      await s.turn();
      const backend = s.now();
      leaves(backend);
      await s.idle();
      expect([backend.cancels, backend.closed]).toEqual([1, true]);
      expect(s.log("permissions_changed").at(-1)).toMatchObject({
        to: "ask", by: "monad", reason: "harness",
        message: "Claude Code did not decide by itself in the way that monad counts on. This session asks again. What Claude was doing was stopped. Commands that it has started can go on.",
      });
      expect(s.log("turn_ended")).toEqual([STOPPED]);
      expect(s.log("error")).toEqual([]);
    });
  }
});

describe("the end of it", () => {
  test("ask again in the middle of an answer stops it, and what waited goes out and asks", async () => {
    const s = await setup();
    await s.turn();
    const backend = s.now();
    s.manager.submit(s.id, s.message({ text: "next" }));
    expect(s.manager.askAgain(s.id, { kind: "device", deviceId: "other", name: "Other" })).toBe(true);
    await until(() => s.now() !== backend && s.now().turns.length === 1, "the next message");
    expect([backend.cancels, backend.closed, s.now().permissions, s.now().turns[0]?.text]).toEqual([1, true, "ask", "next"]);
    expect(s.log("permissions_changed").at(-1)).toEqual({
      from: "auto", to: "ask", by: "Other", deviceId: "other", reason: "person",
      message: "From now on this session asks. What Claude was doing was stopped. Commands that it has started can go on.",
    });
    expect(s.log("turn_ended")).toEqual([STOPPED]);
  });

  test("a question that is open then is settled by who did it", async () => {
    const s = await setup();
    await s.turn();
    const backend = s.now();
    backend.obeys = false;
    const asked = backend.ask();
    s.manager.askAgain(s.id, { kind: "device", deviceId: "other", name: "Other" });
    expect(await soon(asked)).toEqual({ outcome: { outcome: "cancelled" } });
    expect(s.log("permission_resolved").at(-1)).toMatchObject({ by: "Other", deviceId: "other" });
  });

  test("the time that it has to stop is its own, and not that of the vendor after it", async () => {
    const s = await setup(true, { stopDecidingMs: 30 });
    await s.turn();
    const backend = s.now();
    s.manager.submit(s.id, s.message());
    s.manager.askAgain(s.id);
    await until(() => s.now() !== backend && s.now().turns.length === 1, "the next message");
    await Bun.sleep(60);
    expect([s.now().closed, s.manager.inTurn(s.id)]).toEqual([false, true]);
  });

  test("somebody who pressed Stop as well holds the queue, as ever", async () => {
    const s = await setup();
    await s.turn();
    s.now().obeys = false;
    s.manager.submit(s.id, s.message({ text: "next" }));
    s.manager.askAgain(s.id);
    await s.manager.cancel(s.id);
    s.now().turns.at(-1)?.end("cancelled");
    await s.idle();
    expect(s.manager.queue(s.id)).toMatchObject({ held: true, heldFor: "message" });
  });

  test("between two answers there is nothing to stop, and the sentence says so", async () => {
    const s = await setup();
    s.manager.askAgain(s.id);
    expect(s.log("permissions_changed").at(-1)?.message).toBe("From now on this session asks. Commands that it has started can go on.");
    (await s.turn({ permissions: "ask" })).end();
    await s.idle();
    expect(s.backends.map(({ permissions, closed }) => [permissions, closed])).toEqual([["ask", false]]);
  });

  test("a vendor that does not stop is ended", async () => {
    const s = await setup(true, { stopDecidingMs: 30 });
    await s.turn();
    const backend = s.now();
    backend.obeys = false;
    s.manager.askAgain(s.id);
    await s.idle();
    expect([backend.cancels, backend.closed, s.log("turn_ended"), s.log("error")]).toEqual([1, true, [STOPPED], []]);
  });

  test("before its message has left, the message goes to a vendor that asks", async () => {
    const s = await setup();
    const { createBackend } = s.manager as unknown as { createBackend: (...args: unknown[]) => Promise<Backend> };
    const ready = Promise.withResolvers<void>();
    (s.manager as unknown as { createBackend: unknown }).createBackend = async (...args: unknown[]) => {
      const backend = await createBackend(...args);
      if (backend.permissions === "auto") {
        backend.beforeIt = () => ready.promise;
      }
      return backend;
    };
    s.manager.submit(s.id, s.message());
    await until(() => s.now().permissions === "auto", "the vendor");
    s.manager.askAgain(s.id);
    ready.resolve();
    await until(() => s.now().turns.length === 1, "the turn");
    expect([s.now().permissions, s.backends[1]?.turns.length, s.backends[1]?.closed, s.log("error")]).toEqual(["ask", 0, true, []]);
  });

  test("whatever is not so any more ends it, also in the middle, by its own name", async () => {
    const ends: Array<[string, (s: Awaited<ReturnType<typeof setup>>) => void]> = [
      ["computer", (s) => void s.devices.forbid("auto")],
      ["computer", (s) => void s.devices.revoke(s.phone.id, "computer")],
      ["computer", (s) => void s.projects.remove(s.projects.all()[0]?.id as string)],
      ["address", (s) => { s.world.canDecide = "changed_address"; }],
      ["harness", (s) => { s.world.canDecide = "version_too_old"; }],
      ["harness", (s) => { s.world.canDecide = undefined; }],
    ];
    for (const [reason, change] of ends) {
      const s = await setup();
      await s.turn();
      const backend = s.now();
      change(s);
      backend.update({ sessionUpdate: "tool_call", toolCallId: "a", title: "t" }); // The next thing that it does.
      await s.idle();
      const { message } = s.log("permissions_changed").at(-1) as { message: string };
      expect([reason, s.log("permissions_changed").at(-1)?.reason, backend.closed]).toEqual([reason, reason, true]);
      expect(message).toBe(asksAgain("auto", reason as "computer", true));
    }
  });

  test("another AI that goes on ends both, and has nothing of the first one that still runs", () => {
    for (const from of ["skip", "auto"] as const) {
      expect(asksAgain(from, "handover")).toBe("Another AI goes on here. This session asks again.");
    }
  });

  test("a phone that may not any more is heard while its message is answered, also where another one chose it, who still may", async () => {
    for (const when of ["within a moment", "at the next thing that Claude does"]) {
      const s = await setup(true, { lookAtDecidingMs: when === "within a moment" ? 20 : 60_000, stopDecidingMs: 60 });
      const other = s.pair("Other");
      await s.turn({ deviceId: other.id });
      const backend = s.now();
      backend.obeys = false; // It goes on for a while after the cancel, and that is said once.
      s.devices.revoke(other.id, "computer");
      if (when === "within a moment") {
        await until(() => backend.cancels > 0, "the look");
      }
      for (const toolCallId of ["a", "b"]) {
        backend.update({ sessionUpdate: "tool_call", toolCallId, title: "t" });
      }
      await s.idle();
      expect([when, backend.closed, s.log("turn_ended"), s.log("error"), s.log("permissions_changed").length]).toEqual([
        when, true, [STOPPED], [{ message: SENDER_MAY_NOT, notice: true }], 1,
      ]);
      // What the other one chose holds for its own messages.
      s.manager.recheckPermissions();
      await s.turn();
      expect([s.now().permissions, s.manager.permissionsOf(s.id).permissions]).toEqual(["auto", "auto"]);
      s.manager.recheckPermissions();
      expect([s.now().cancels, s.log("error").length]).toEqual([0, 1]);
    }
  });

  test("nothing looks any more once the answer is over", async () => {
    const looks = new Set<unknown>();
    const { setInterval: set, clearInterval: clear } = globalThis;
    cleanups.push(() => Object.assign(globalThis, { setInterval: set, clearInterval: clear }));
    Object.assign(globalThis, {
      setInterval: (look: () => void, ms: number) => {
        const timer = set(look, ms);
        looks.add(ms === 12_345 ? timer : undefined);
        return timer;
      },
      clearInterval: (timer: Parameters<typeof clear>[0]) => {
        looks.delete(timer);
        clear(timer);
      },
    });
    const s = await setup(true, { lookAtDecidingMs: 12_345 });
    const turn = await s.turn();
    looks.delete(undefined);
    expect(looks.size).toBe(1);
    turn.end();
    await s.idle();
    expect(looks.size).toBe(0);
  });

  test("another monadd that had the session ask is heard at the next thing that Claude does, and also where that does nothing new", async () => {
    for (const what of ["a call", "nothing"]) {
      const s = await setup(true, { lookAtDecidingMs: what === "a call" ? 60_000 : 20 });
      await s.turn();
      const backend = s.now();
      await Bun.sleep(60);
      expect([what, backend.cancels]).toEqual([what, 0]);
      s.store.setPermissions(s.id, s.store.permissionsRow(s.id), null); // As that one writes it.
      if (what === "a call") {
        backend.update({ sessionUpdate: "tool_call", toolCallId: "a", title: "t" });
      }
      await s.idle();
      expect([what, backend.closed, s.log("turn_ended"), s.log("error")]).toEqual([what, true, [STOPPED], []]);
    }
  });

  test("an hour without a message, a switch of the mode and a close end it as they end nothing asks", async () => {
    const hour = await setup(true, { permissionsEndMs: 30 });
    await until(() => hour.manager.permissionsOf(hour.id).permissions === "ask", "the end of the hour");
    expect(hour.log("permissions_changed").at(-1)).toMatchObject({ reason: "hour", message: "No message went out for an hour. This session asks again." });

    const mode = await setup();
    await mode.turn();
    await mode.manager.setMode(mode.id, "review").catch(() => {});
    await mode.idle();
    expect([mode.backends[1]?.closed, mode.log("permissions_changed").at(-1)?.reason]).toEqual([true, "mode"]);

    const closed = await setup();
    await closed.turn();
    await closed.manager.close(closed.id);
    // The answer has ended by then, so the sentence says nothing of it.
    expect(closed.now().closed).toBe(true);
    expect(closed.log("permissions_changed").at(-1)).toMatchObject({ reason: "closed", message: "This session was closed. When it is opened again, it asks." });
  });

  test("a store that cannot write it keeps the answer from nothing: it is stopped all the same", async () => {
    const s = await setup();
    await s.turn();
    const backend = s.now();
    const { append } = s.store;
    s.store.append = ((id: string, kind: string, ...rest: unknown[]) => {
      if (kind === "permissions_changed") {
        throw new Error("database is locked");
      }
      return (append as (...args: unknown[]) => unknown).call(s.store, id, kind, ...rest);
    }) as typeof s.store.append;
    expect(() => s.manager.askAgain(s.id)).toThrow("database is locked");
    await s.idle();
    expect(backend.closed).toBe(true);
    s.store.append = append;
    await until(() => s.manager.recheckPermissions() === 1 || s.manager.permissionsOf(s.id).permissions === "ask", "the event");
    expect(s.log("permissions_changed").at(-1)).toMatchObject({ to: "ask", reason: "person" });
  });
});
