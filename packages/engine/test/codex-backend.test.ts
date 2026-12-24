import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import type { SessionRecord } from "@aaroncx/protocol";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";
import { type BackendHooks, BackendSetupError, type SessionBackend, SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/** What the engine does otherwise for a session with Codex than for one with Claude Code (decision record 0020). */

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

function open(idleEndMs = 0) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "monad-codex-engine-")));
  closers.push(() => removeDir(dir));
  const store = new SessionStore({ dbPath: join(dir, "monad.db"), index: false });
  closers.push(() => store.close());
  const records: SessionRecord[] = [];
  const said: string[] = [];
  /** Ends the backend with the next message on its way: its vendor never has it. */
  const crash = { next: false };
  const manager = new SessionManager({
    store,
    idleEndMs,
    createBackend: (record, hooks: BackendHooks): SessionBackend => {
      records.push(record);
      let ended = false;
      hooks.setAgentSessionId(record.agentSessionId ?? `conversation-${records.length}`);
      return {
        get ended() {
          return ended;
        },
        prompt: async ({ prompt }: PromptRequest, beforeSend): Promise<PromptResponse> => {
          beforeSend();
          if (crash.next) {
            crash.next = false;
            ended = true;
            throw new BackendSetupError("the program ended", "Codex ended before it had the message");
          }
          said.push(prompt[0]?.type === "text" ? prompt[0].text : "");
          return { stopReason: "end_turn" };
        },
        cancel: async () => {},
        close: async () => {
          ended = true;
        },
      };
    },
  });
  closers.push(() => manager.shutdown());
  return { dir, store, manager, records, said, crash };
}

async function until(ready: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 20_000;
  while (!ready()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await Bun.sleep(5);
  }
}

test("a review, a fix session and one about a pull request do not start with Codex, and are told what to take instead", () => {
  const { dir, manager, store } = open();
  const pr = { repo: "a/b", number: 1, url: "https://example.com", headSha: "h", baseRef: "main", baseSha: "b", title: "t" };
  const only = "Codex is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.";
  for (const more of [{ mode: "review" as const }, { mode: "fix" as const }, { pr }]) {
    expect(() => manager.createRecord({ cwd: dir, backend: "codex-acp", ...more })).toThrow(only);
    expect(manager.createRecord({ cwd: dir, ...more }).backend).toBe("claude-acp");
  }
  expect(store.list().map(({ backend }) => backend)).toEqual(["claude-acp", "claude-acp", "claude-acp"]);
});

test("a session with Codex is not switched to another mode, and goes on as it was", async () => {
  const { dir, manager, records, said } = open();
  const { id } = await manager.create({ cwd: dir, backend: "codex-acp" });
  for (const mode of ["review", "fix"] as const) {
    const refused = await manager.setMode(id, mode).then(
      () => "switched",
      (error: Error) => error.message,
    );
    expect(refused).toBe("Codex is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.");
  }
  expect([manager.get(id)?.mode, records.length]).toEqual(["interactive", 1]);
  await manager.setMode(id, "interactive");
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
  expect(said).toEqual(["go"]);
});

test("the idle end counts for it, and the next message goes to its conversation", async () => {
  const { dir, manager, records, said } = open(30);
  const { id } = await manager.create({ cwd: dir, backend: "codex-acp" });
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "one" }] });
  await until(() => manager.activeBackends().length === 0, "the idle end");
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "two" }] });
  expect([said, records.map(({ agentSessionId }) => agentSessionId)]).toEqual([["one", "two"], [undefined, "conversation-1"]]);
});

test("a conversation without a message is not loaded: Codex keeps none", async () => {
  const { dir, manager, records } = open(30);
  const { id } = await manager.create({ cwd: dir, backend: "codex-acp" });
  await until(() => manager.activeBackends().length === 0, "the idle end");
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "one" }] });
  expect(records.map(({ agentSessionId }) => agentSessionId)).toEqual([undefined, undefined]);
});

test("a command that the gate refuses is not sent, from the computer or a phone, and one that waited is taken back", async () => {
  const { dir, manager, store, said } = open();
  const { id } = await manager.create({ cwd: dir, backend: "codex-acp" });
  const sentence = "This command works only in Codex's own terminal.";
  const refused = await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "/review" }] }).then(
    () => "sent",
    (error: Error) => error.message,
  );
  expect(refused).toBe(sentence);
  expect(() => manager.submit(id, { promptId: "p", text: "/compact", deviceId: "d" })).toThrow(sentence);
  store.writing.enqueue(id, { promptId: "old", text: "/goal win", deviceId: "d" });
  await manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "go" }] });
  await until(() => store.replayKinds(id, ["error"]).length > 0, "the word about it");
  expect(store.replayKinds(id, ["error"]).map(({ payload }) => payload)).toEqual([{ message: `A waiting message was not sent. ${sentence}` }]);
  expect(said).toEqual(["go"]);
});

test("a message that was let out and that Codex never had waits, and goes out once, to a conversation that is there", async () => {
  const { dir, manager, store, records, said, crash } = open();
  const { id } = await manager.create({ cwd: dir, backend: "codex-acp" });
  crash.next = true;
  manager.submit(id, { promptId: "one", text: "one", deviceId: "d", signed: true });
  await until(() => !manager.inTurn(id), "the end of the turn");
  const [{ seq } = { seq: 0 }] = store.replayKinds(id, ["prompt"]);
  expect(store.replayKinds(id, ["error"]).map(({ payload }) => payload)).toEqual([
    { message: "Codex ended before it had the message. The message was not sent. It waits: send a message, and both are sent.", notSent: seq, becomes: "waits" },
  ]);
  expect(manager.queue(id)).toMatchObject({ held: true, prompts: [{ promptId: "one", text: "one" }] });
  manager.submit(id, { promptId: "two", text: "two", deviceId: "d", signed: true });
  await until(() => said.length === 2, "both messages");
  expect(said).toEqual(["one", "two"]);
  // Codex keeps no conversation without a message, and it had none.
  expect(records.map(({ agentSessionId }) => agentSessionId)).toEqual([undefined, undefined]);
});
