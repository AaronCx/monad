import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import type { EventRecord, SessionMode, SessionPr, TrustLevel } from "@aaroncx/protocol";
import { CLAUDE_HARNESS, createClaudeBackend, defaultChildEnv, vendorModeAllowed } from "../src/index.ts";
import { toldBy } from "../../engine/test/fixtures/log-events.ts";
import { removeDir } from "./fixtures/remove-dir.ts";

/**
 * Decision 0007 vendor layering: every session gets session/set_mode right
 * after the vendor session/new or session/load and before any prompt
 * reaches the vendor: "plan" for review, "default" for fix and interactive.
 * Left alone, claude-agent-acp 0.119.2 starts a session in "auto" and
 * resumes a loaded one in its transcript's mode. The empty acknowledgment is
 * success; nothing waits for a current_mode_update (the vendor sends none
 * when a client-initiated switch took).
 *
 * Fail closed: when the vendor does not offer the mode, rejects set_mode, or
 * reports another mode while answering, the session does not run, and the
 * log says why.
 *
 * The fake agent records every session/set_mode and session/prompt as one
 * JSON line in <cwd>/fake-agent-modes.jsonl, and every session/new and
 * session/load in <cwd>/fake-agent-mcp.jsonl.
 */

const FIXTURE = fileURLToPath(new URL("./fixtures/fake-agent.ts", import.meta.url));

const PR: SessionPr = {
  repo: "example/repo",
  number: 7,
  url: "https://github.com/example/repo/pull/7",
  headSha: "1111111111111111111111111111111111111111",
  baseRef: "main",
  baseSha: "2222222222222222222222222222222222222222",
  title: "a pull request",
};

interface RecordedCall {
  method: string;
  sessionId: string;
  modeId?: string;
}

function recordedCalls(cwd: string): RecordedCall[] {
  const file = join(cwd, "fake-agent-modes.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as RecordedCall);
}

/** The modeId of every session/set_mode the vendor received, in order. */
function recordedModes(cwd: string): Array<string | undefined> {
  return recordedCalls(cwd)
    .filter((call) => call.method === "session/set_mode")
    .map((call) => call.modeId);
}

/** session/new and session/load as the vendor received them, in order. */
function recordedOpens(cwd: string): string[] {
  const file = join(cwd, "fake-agent-mcp.jsonl");
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { method: string }).method);
}

/**
 * Run in reverse order of registration. A session's cwd must be registered
 * before the manager whose vendor process runs in it, so the vendor is
 * stopped first: Windows refuses to remove a live process's cwd.
 */
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

function tempCwd(): string {
  const cwd = mkdtempSync(join(tmpdir(), "monad-vendor-mode-"));
  // Retried, unlike in vendor-session-options.test.ts: some tests here end
  // with a vendor the manager stopped on its own (SessionManager.dropBackend),
  // and manager.shutdown() does not wait for a stop it did not start.
  cleanups.push(() => removeDir(cwd));
  return cwd;
}

function memoryStore(): SessionStore {
  const store = new SessionStore({ dbPath: ":memory:" });
  cleanups.push(() => store.close());
  return store;
}

function managerOver(store: SessionStore, ...flags: string[]): SessionManager {
  const home = tempCwd(); // A review reads the user's own settings of the vendor: none of this machine's here.
  const manager = new SessionManager({
    store,
    createBackend: createClaudeBackend({ command: [process.execPath, FIXTURE, ...flags], env: { ...defaultChildEnv({}), HOME: home, USERPROFILE: home } }),
  });
  cleanups.push(() => manager.shutdown());
  return manager;
}

function makeHarness(...flags: string[]): {
  manager: SessionManager;
  store: SessionStore;
  cwd: string;
} {
  const store = memoryStore();
  const cwd = tempCwd();
  return { manager: managerOver(store, ...flags), store, cwd };
}

function textPrompt(id: string, text: string) {
  return { sessionId: id, prompt: [{ type: "text" as const, text }] };
}

function errorMessages(events: EventRecord[]): string[] {
  return events
    .filter((event) => event.kind === "error")
    .map((event) => toldBy(event.payload));
}

describe("vendor mode layering (decision 0007)", () => {
  test("a review session sets plan mode right after session/new", async () => {
    const { manager, cwd } = makeHarness();
    await manager.create({ cwd, mode: "review" });
    expect(recordedModes(cwd)).toEqual(["plan"]);
  });

  test("a fix session sets default mode explicitly", async () => {
    const { manager, cwd } = makeHarness();
    await manager.create({ cwd, mode: "fix" });
    expect(recordedModes(cwd)).toEqual(["default"]);
  });

  test("an interactive session sets default mode explicitly", async () => {
    const { manager, cwd } = makeHarness();
    await manager.create({ cwd, mode: "interactive" });
    expect(recordedModes(cwd)).toEqual(["default"]);
  });

  test("setMode on a live session re-layers the vendor mode", async () => {
    const { manager, cwd } = makeHarness();
    const record = await manager.create({ cwd, mode: "review" });
    await manager.setMode(record.id, "fix");
    expect(recordedModes(cwd)).toEqual(["plan", "default"]);
    expect(manager.get(record.id)?.mode).toBe("fix");
  });

  test("a restored review session re-applies plan mode after session/load", async () => {
    const store = memoryStore();
    const cwd = tempCwd();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "review" });
    await first.shutdown();

    // Prompting forces the backend restart through the session/load path.
    const second = managerOver(store);
    await second.prompt(record.id, textPrompt(record.id, "hello again"));
    expect(recordedModes(cwd)).toEqual(["plan", "plan"]);
  });

  test("a current_mode_update naming the mode asked for is not a failure", async () => {
    const { manager, cwd } = makeHarness("--report-mode=plan");
    await manager.create({ cwd, mode: "review" });
    expect(recordedModes(cwd)).toEqual(["plan"]);
  });
});

describe("the mode on create and on restore, before any prompt", () => {
  const cases: Array<{
    label: string;
    mode: SessionMode;
    trust: TrustLevel;
    pr?: SessionPr;
    vendorMode: string;
  }> = [
    { label: "interactive", mode: "interactive", trust: "trusted", vendorMode: "default" },
    { label: "review, trusted", mode: "review", trust: "trusted", pr: PR, vendorMode: "plan" },
    { label: "review, untrusted", mode: "review", trust: "untrusted", pr: PR, vendorMode: "plan" },
    { label: "fix", mode: "fix", trust: "untrusted", pr: PR, vendorMode: "default" },
  ];

  for (const { label, mode, trust, pr, vendorMode } of cases) {
    test(`${label}: ${vendorMode} on session/new and again on session/load`, async () => {
      const store = memoryStore();
      const cwd = tempCwd();
      const first = managerOver(store);
      const record = await first.create({ cwd, mode, trust, pr });
      await first.shutdown();
      const second = managerOver(store);
      await second.prompt(record.id, textPrompt(record.id, "after restart"));

      expect(recordedOpens(cwd)).toEqual(["session/new", "session/load"]);
      // The created session's mode was set, then the restored one's, and
      // only then did the first prompt reach the vendor.
      expect(recordedCalls(cwd).map((call) => [call.method, call.modeId])).toEqual([
        ["session/set_mode", vendorMode],
        ["session/set_mode", vendorMode],
        ["session/prompt", undefined],
      ]);
    });
  }
});

describe("vendorModeAllowed", () => {
  test("a mode the vendor switches to itself is allowed only where monad would put it, or plan in interactive", () => {
    const table: Array<[SessionMode, string, boolean]> = [
      ["interactive", "default", true],
      ["interactive", "plan", true],
      ["interactive", "auto", false],
      ["interactive", "acceptEdits", false],
      ["interactive", "bypassPermissions", false],
      ["interactive", "dontAsk", false],
      ["review", "plan", true],
      ["review", "default", false],
      ["review", "auto", false],
      ["fix", "default", true],
      ["fix", "plan", false],
      ["fix", "auto", false],
      ["fix", "acceptEdits", false],
    ];
    for (const [mode, vendorMode, allowed] of table) {
      expect([mode, vendorMode, vendorModeAllowed(CLAUDE_HARNESS.modes as Record<SessionMode, string>, mode, vendorMode)]).toEqual([
        mode,
        vendorMode,
        allowed,
      ]);
    }
  });
});

/**
 * A human answering the vendor's plan approval in an interactive session.
 * The fake agent's "fake-agent:plan-approval" prompt switches the session to
 * plan, then asks to leave it with the options the real adapter builds; the
 * chosen option switches the session to the mode it names, reported with a
 * current_mode_update like any switch the vendor makes itself.
 */
describe("a mode the vendor switches to on its own", () => {
  function humanChoosing(optionId: string): { client: SessionClient; offered: string[][] } {
    const offered: string[][] = [];
    const client: SessionClient = {
      onEvent() {},
      requestPermission: (params) => {
        offered.push(params.options.map((option) => option.optionId));
        return Promise.resolve({ outcome: { outcome: "selected", optionId } });
      },
    };
    return { client, offered };
  }

  function reportedModes(events: EventRecord[]): string[] {
    return events
      .filter((event) => event.kind === "update")
      .map((event) => (event.payload as { update: { sessionUpdate: string; currentModeId?: string } }).update)
      .filter((update) => update.sessionUpdate === "current_mode_update")
      .map((update) => update.currentModeId as string);
  }

  async function until(condition: () => boolean, label: string): Promise<void> {
    for (let i = 0; i < 200 && !condition(); i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    if (!condition()) {
      throw new Error(`timed out waiting for ${label}`);
    }
  }

  test("a plan approved for default leaves the session in default, untouched", async () => {
    const { manager, store, cwd } = makeHarness();
    const record = await manager.create({ cwd, mode: "interactive" });
    const human = humanChoosing("exit-plan-default");
    manager.attach(record.id, human.client);

    const response = await manager.prompt(
      record.id,
      textPrompt(record.id, "fake-agent:plan-approval"),
      human.client,
    );
    expect(response.stopReason).toBe("end_turn");
    // The options the human saw: no bypassPermissions in a monad session.
    expect(human.offered).toEqual([["exit-plan-default", "exit-plan-auto", "reject"]]);
    const events = store.replay(record.id);
    expect(reportedModes(events)).toEqual(["plan", "default"]);
    expect(recordedModes(cwd)).toEqual(["default"]);
    expect(errorMessages(events)).toEqual([]);
  });

  test("a plan approved with auto: monad sets default again at once and says so", async () => {
    const { manager, store, cwd } = makeHarness();
    const record = await manager.create({ cwd, mode: "interactive" });
    const human = humanChoosing("exit-plan-auto");
    manager.attach(record.id, human.client);

    await manager.prompt(record.id, textPrompt(record.id, "fake-agent:plan-approval"), human.client);
    await until(() => recordedModes(cwd).length === 2, "monad's second set_mode");
    expect(recordedModes(cwd)).toEqual(["default", "default"]);
    await until(() => errorMessages(store.replay(record.id)).length === 1, "the error event");

    const events = store.replay(record.id);
    expect(reportedModes(events)).toEqual(["plan", "auto"]);
    expect(errorMessages(events)).toEqual([
      `notice: the vendor switched this session to its "auto" mode, which monad's interactive mode does not allow; monad set the session's mode again`,
    ]);
    // The report comes first in the log, then monad's answer to it.
    const reportSeq = events.find(
      (event) =>
        event.kind === "update" &&
        (event.payload as { update: { currentModeId?: string } }).update.currentModeId === "auto",
    )?.seq;
    const errorSeq = events.find((event) => event.kind === "error")?.seq;
    expect(errorSeq).toBeGreaterThan(reportSeq as number);
    // Same vendor process, still serving the session.
    expect(manager.activeBackends()).toHaveLength(1);
    const next = await manager.prompt(record.id, textPrompt(record.id, "after the plan"));
    expect(next.stopReason).toBe("end_turn");
    expect(recordedOpens(cwd)).toEqual(["session/new"]);
  });

  test("a report the log cannot take is still answered: monad sets the mode again", async () => {
    // Verify finding R4-1: the report was appended before it went to the
    // engine, so a store that could not append it (a full disk, a busy
    // database) left the vendor running in auto: no set_mode, no stop and
    // no event.
    class ModeReportFailingStore extends SessionStore {
      override append(sessionId: string, kind: EventRecord["kind"], payload: unknown): EventRecord {
        const update = (payload as { update?: { sessionUpdate?: string; currentModeId?: string } } | null)
          ?.update;
        if (kind === "update" && update?.sessionUpdate === "current_mode_update" && update.currentModeId === "auto") {
          throw new Error("database or disk is full");
        }
        return super.append(sessionId, kind, payload);
      }
    }
    const store = new ModeReportFailingStore({ dbPath: ":memory:" });
    cleanups.push(() => store.close());
    const cwd = tempCwd();
    const manager = managerOver(store);
    const record = await manager.create({ cwd, mode: "interactive" });
    const human = humanChoosing("exit-plan-auto");
    manager.attach(record.id, human.client);

    const daemonLog = spyOn(console, "error").mockImplementation(() => {});
    try {
      const response = await manager.prompt(
        record.id,
        textPrompt(record.id, "fake-agent:plan-approval"),
        human.client,
      );
      expect(response.stopReason).toBe("end_turn");
      await until(() => recordedModes(cwd).length === 2, "monad's second set_mode");
      await until(() => errorMessages(store.replay(record.id)).length === 1, "the error event");
      // The failed append itself goes to the daemon log, through the SDK.
      expect(daemonLog.mock.calls.map(([line]) => String(line))).toEqual(["Error handling notification"]);
    } finally {
      daemonLog.mockRestore();
    }
    expect(recordedModes(cwd)).toEqual(["default", "default"]);
    const events = store.replay(record.id);
    expect(reportedModes(events)).toEqual(["plan"]);
    expect(errorMessages(events)).toEqual([
      `notice: the vendor switched this session to its "auto" mode, which monad's interactive mode does not allow; monad set the session's mode again`,
    ]);
    expect(manager.activeBackends()).toHaveLength(1);
  });

  test("a late report of the mode being left does not stop the approved turn: monad sets the mode once more", async () => {
    // Verify finding FX-4: the auto frame arrives again while monad's own
    // set_mode default runs. Treated as "the vendor reported another mode
    // while answering", it stopped the vendor process and killed the turn
    // the human had just approved.
    const { manager, store, cwd } = makeHarness("--stale-mode-reports=1", "--turn-continues-ms=300");
    const record = await manager.create({ cwd, mode: "interactive" });
    const human = humanChoosing("exit-plan-auto");
    manager.attach(record.id, human.client);

    const response = await manager.prompt(
      record.id,
      textPrompt(record.id, "fake-agent:plan-approval"),
      human.client,
    );
    expect(response.stopReason).toBe("end_turn");
    await until(() => errorMessages(store.replay(record.id)).length === 2, "both error events");

    // The session's own set_mode, the one the approval caused, and one more
    // because the vendor's last report still named auto.
    expect(recordedModes(cwd)).toEqual(["default", "default", "default"]);
    const events = store.replay(record.id);
    expect(reportedModes(events)).toEqual(["plan", "auto", "auto"]);
    const setAgain = `notice: the vendor switched this session to its "auto" mode, which monad's interactive mode does not allow; monad set the session's mode again`;
    expect(errorMessages(events)).toEqual([setAgain, setAgain]);
    expect(manager.activeBackends()).toHaveLength(1);
    expect(recordedOpens(cwd)).toEqual(["session/new"]);
  });

  test("a late report on every set_mode still stops the vendor process after two", async () => {
    const { manager, store, cwd } = makeHarness("--stale-mode-reports=5", "--turn-continues-ms=300");
    const record = await manager.create({ cwd, mode: "interactive" });
    const human = humanChoosing("exit-plan-auto");
    manager.attach(record.id, human.client);

    await manager
      .prompt(record.id, textPrompt(record.id, "fake-agent:plan-approval"), human.client)
      .catch(() => undefined);
    await until(() => manager.activeBackends().length === 0, "the backend to stop");
    await new Promise((resolve) => setTimeout(resolve, 100));

    expect(recordedModes(cwd)).toEqual(["default", "default", "default"]);
    const messages = errorMessages(store.replay(record.id));
    expect(messages.filter((text) => text.includes("monad set the session's mode again"))).toHaveLength(2);
    expect(messages.filter((text) => text.includes("so the session's vendor process was stopped"))).toEqual([
      `the vendor switched this session to its "auto" mode, which monad's interactive mode does not allow, after monad had already set the session's mode again 2 times in this turn, so the session's vendor process was stopped`,
    ]);
  });

  test("when setting the mode again fails, the vendor process is stopped", async () => {
    const { manager, store, cwd } = makeHarness("--refuse-mode-after=1");
    const record = await manager.create({ cwd, mode: "interactive" });
    const human = humanChoosing("exit-plan-auto");
    manager.attach(record.id, human.client);

    // The stop can land before or after the turn's own answer arrives.
    await manager
      .prompt(record.id, textPrompt(record.id, "fake-agent:plan-approval"), human.client)
      .catch(() => undefined);
    await until(() => manager.activeBackends().length === 0, "the backend to stop");
    await until(
      () =>
        errorMessages(store.replay(record.id)).some((text) =>
          text.includes("setting its mode again failed, so the session's vendor process was stopped"),
        ),
      "the error event",
    );
    expect(recordedModes(cwd)).toEqual(["default", "default"]);
  });

  test("a vendor that leaves the mode after every set_mode is stopped after two, with one error event", async () => {
    // Verify finding FX-5: before the cap this looped forever, about 280
    // set_mode calls and error events a second.
    const { manager, store, cwd } = makeHarness("--report-mode-after-set=auto");
    const record = await manager.create({ cwd, mode: "interactive" });
    const human = humanChoosing("exit-plan-auto");
    manager.attach(record.id, human.client);

    // The stop can land before or after the turn's own answer arrives.
    await manager
      .prompt(record.id, textPrompt(record.id, "fake-agent:plan-approval"), human.client)
      .catch(() => undefined);
    await until(() => manager.activeBackends().length === 0, "the backend to stop");
    await new Promise((resolve) => setTimeout(resolve, 200));

    // The session's own set_mode, then two more, and nothing after them.
    expect(recordedModes(cwd)).toEqual(["default", "default", "default"]);
    const messages = errorMessages(store.replay(record.id));
    expect(messages.filter((text) => text.includes("monad set the session's mode again"))).toHaveLength(2);
    expect(messages.filter((text) => text.includes("so the session's vendor process was stopped"))).toEqual([
      `the vendor switched this session to its "auto" mode, which monad's interactive mode does not allow, after monad had already set the session's mode again 2 times in this turn, so the session's vendor process was stopped`,
    ]);

    // The next prompt is served by a new vendor process.
    const next = await manager.prompt(record.id, textPrompt(record.id, "after the stop"));
    expect(next.stopReason).toBe("end_turn");
    expect(recordedOpens(cwd)).toEqual(["session/new", "session/load"]);
  });

  test("a stop while the approved turn is running says why before the turn's own failure", async () => {
    // Verify finding V1-4: the stop closed the connection first, so the
    // turn's generic "ACP connection closed" reached the log before the
    // event saying why the vendor process was stopped.
    const left = `the vendor switched this session to its "auto" mode, which monad's interactive mode does not allow`;
    const cases: Array<{ flags: string[]; expected: string[] }> = [
      {
        flags: ["--report-mode-after-set=auto", "--turn-continues-ms=400"],
        expected: [
          `notice: ${left}; monad set the session's mode again`,
          `notice: ${left}; monad set the session's mode again`,
          `${left}, after monad had already set the session's mode again 2 times in this turn, so the session's vendor process was stopped`,
          "ACP connection closed",
        ],
      },
      {
        flags: ["--refuse-mode-after=1", "--turn-continues-ms=400"],
        expected: [
          `${left}, and setting its mode again failed, so the session's vendor process was stopped: vendor session/set_mode "default" for monad's interactive mode failed: Internal error: fake-agent: refusing set_mode after the first 1`,
          "ACP connection closed",
        ],
      },
      {
        // Verify finding F3-2: the vendor reports auto again inside every
        // set_mode monad sends to put the session back. Raised from inside
        // that set_mode, the report's answer logged the stop before the
        // event saying the set_mode it came from had set the mode again.
        flags: ["--stale-mode-reports=5", "--turn-continues-ms=400"],
        expected: [
          `notice: ${left}; monad set the session's mode again`,
          `notice: ${left}; monad set the session's mode again`,
          `${left}, after monad had already set the session's mode again 2 times in this turn, so the session's vendor process was stopped`,
          "ACP connection closed",
        ],
      },
    ];
    for (const { flags, expected } of cases) {
      const { manager, store, cwd } = makeHarness(...flags);
      const record = await manager.create({ cwd, mode: "interactive" });
      const human = humanChoosing("exit-plan-auto");
      manager.attach(record.id, human.client);

      const outcome = await manager
        .prompt(record.id, textPrompt(record.id, "fake-agent:plan-approval"), human.client)
        .then(
          (response) => response.stopReason,
          (error: Error) => `rejected: ${error.message}`,
        );
      await until(
        () => errorMessages(store.replay(record.id)).length >= expected.length,
        "every error event",
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect([flags, outcome]).toEqual([flags, "rejected: ACP connection closed"]);
      expect([flags, errorMessages(store.replay(record.id))]).toEqual([flags, expected]);
    }
  });
});

describe("a session whose vendor mode cannot be set does not run", () => {
  const failures: Array<{ label: string; flags: string[]; mode: SessionMode; message: string }> = [
    {
      label: "the vendor does not offer the mode",
      // Every monad session asks the vendor to leave bypassPermissions out,
      // so the vendor offers the rest of the list.
      flags: ["--modes=default,acceptEdits,auto,bypassPermissions"],
      mode: "review",
      message: `vendor does not offer mode "plan" (offered: default, acceptEdits, auto), which monad's review mode needs`,
    },
    {
      label: "the vendor offers no modes at all",
      flags: ["--no-modes"],
      mode: "interactive",
      message: `vendor does not offer mode "default" (offered: none), which monad's interactive mode needs`,
    },
    {
      label: "the vendor rejects set_mode",
      flags: ["--refuse-mode=default"],
      mode: "fix",
      message: `vendor session/set_mode "default" for monad's fix mode failed`,
    },
    {
      label: "the vendor reports another mode while answering",
      flags: ["--report-mode=auto"],
      mode: "interactive",
      message: 'vendor reports mode "auto" after session/set_mode "default"',
    },
  ];

  for (const { label, flags, mode, message } of failures) {
    test(`on create: ${label}`, async () => {
      const { manager, store, cwd } = makeHarness(...flags);
      await expect(manager.create({ cwd, mode })).rejects.toThrow(message);

      const [record] = manager.list();
      expect(record).toBeDefined();
      const events = store.replay(record?.id as string);
      expect(errorMessages(events)).toEqual([expect.stringContaining(message)]);
      expect(errorMessages(events)[0]).not.toStartWith("notice: ");
      expect(manager.activeBackends()).toEqual([]);

      // A prompt starts the backend again, which fails the same way, so the
      // vendor never sees a prompt.
      await expect(
        manager.prompt(record?.id as string, textPrompt(record?.id as string, "hello")),
      ).rejects.toThrow(message);
      expect(recordedCalls(cwd).some((call) => call.method === "session/prompt")).toBe(false);
    });
  }

  test("on restore: a failed set_mode after session/load does not fall back to a fresh session", async () => {
    const store = memoryStore();
    const cwd = tempCwd();
    const first = managerOver(store);
    const record = await first.create({ cwd, mode: "review", trust: "untrusted", pr: PR });
    await first.shutdown();

    const second = managerOver(store, "--refuse-mode=plan");
    await expect(second.prompt(record.id, textPrompt(record.id, "after restart"))).rejects.toThrow(
      `vendor session/set_mode "plan" for monad's review mode failed`,
    );
    // The load worked; it is the mode that failed, and that is not a reason
    // to open a second, fresh vendor session.
    expect(recordedOpens(cwd)).toEqual(["session/new", "session/load"]);
    expect(recordedCalls(cwd).some((call) => call.method === "session/prompt")).toBe(false);
    expect(
      errorMessages(store.replay(record.id)).some((text) =>
        text.includes(`vendor session/set_mode "plan" for monad's review mode failed`),
      ),
    ).toBe(true);
    expect(second.activeBackends()).toEqual([]);
  });

  test("on a live mode switch: the backend is stopped instead of left in the old mode", async () => {
    const { manager, store, cwd } = makeHarness("--refuse-mode=default");
    const record = await manager.create({ cwd, mode: "review" });
    expect(manager.activeBackends()).toHaveLength(1);

    // Awaited, not expect(...).rejects: bun waits for that promise in an
    // event loop nested inside the running callback. Here that callback is the
    // read that delivered this vendor's last answer, and on Windows a pipe's
    // next read starts only once it returns, so the refusal never arrived.
    const refusal = await manager.setMode(record.id, "fix").then(
      () => "switched",
      (error: Error) => error.message,
    );
    expect(refusal).toContain(`vendor session/set_mode "default" for monad's fix mode failed`);
    expect(manager.activeBackends()).toEqual([]);
    expect(
      errorMessages(store.replay(record.id)).some((text) =>
        text.includes("switching to fix failed, so the session's vendor process was stopped and it stays in review mode"),
      ),
    ).toBe(true);

    // The next prompt restarts the backend in the mode from before.
    expect(manager.get(record.id)?.mode).toBe("review");
    await manager.prompt(record.id, textPrompt(record.id, "fix it"));
    expect(recordedModes(cwd)).toEqual(["plan", "default", "plan"]);
  });
});
