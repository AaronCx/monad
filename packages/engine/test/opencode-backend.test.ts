import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import type { SessionRecord } from "@aaroncx/protocol";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";
import { type BackendHooks, type SessionBackend, SessionManager, SessionOptionError } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";

/** What the engine does otherwise for a session with opencode than for one with Claude Code (decision record 0021). */

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

function open() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "monad-opencode-engine-")));
  closers.push(() => removeDir(dir));
  const store = new SessionStore({ dbPath: join(dir, "monad.db"), index: false });
  closers.push(() => store.close());
  /** The model of each message, as the backend had it. */
  const used: Array<string | undefined> = [];
  const manager = new SessionManager({
    store,
    createBackend: (record: SessionRecord, _hooks: BackendHooks): SessionBackend => {
      let { model } = record;
      return {
        useOptions: (options) => {
          model = options.model;
        },
        prompt: async (_params: PromptRequest, beforeSend): Promise<PromptResponse> => {
          beforeSend();
          used.push(model);
          return { stopReason: "end_turn" };
        },
        cancel: async () => {},
        close: async () => {},
      };
    },
  });
  closers.push(() => manager.shutdown());
  return { dir, store, manager, used };
}

const model = "anthropic/claude-x";
const go = (sessionId: string): PromptRequest => ({ sessionId, prompt: [{ type: "text", text: "go" }] });

test("a session with opencode names its model, or it is not made", () => {
  const { dir, manager, store } = open();
  expect(() => manager.createRecord({ cwd: dir, backend: "opencode-acp" })).toThrow("opencode takes no model by itself. Pick one for this chat.");
  expect(store.list()).toEqual([]);
  expect(manager.createRecord({ cwd: dir, backend: "opencode-acp", model })).toMatchObject({ backend: "opencode-acp", model });
});

test("a review, a fix session and one about a pull request do not start with opencode, and are told what to take instead", async () => {
  const { dir, manager, store } = open();
  const pr = { repo: "a/b", number: 1, url: "https://example.com", headSha: "h", baseRef: "main", baseSha: "b", title: "t" };
  const only = "opencode is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.";
  for (const more of [{ mode: "review" as const }, { mode: "fix" as const }, { pr }]) {
    expect(() => manager.createRecord({ cwd: dir, backend: "opencode-acp", model, ...more })).toThrow(only);
  }
  expect(store.list()).toEqual([]);
  const { id } = await manager.create({ cwd: dir, backend: "opencode-acp", model });
  for (const mode of ["review", "fix"] as const) {
    const refused = await manager.setMode(id, mode).then(
      () => "switched",
      (error: Error) => error.message,
    );
    expect(refused).toBe(only);
  }
  expect(manager.get(id)?.mode).toBe("interactive");
});

test("another model of the same provider holds from the next message on, and one of another provider is refused", async () => {
  const { dir, manager, store, used } = open();
  const { id } = await manager.create({ cwd: dir, backend: "opencode-acp", model });
  await manager.prompt(id, go(id));
  expect(manager.setOptions(id, { backend: "opencode-acp", model: "anthropic/claude-y", effort: "high" })).toBe("changed");
  await manager.prompt(id, go(id));
  const refusal = (other: string | undefined): unknown => {
    try {
      return manager.setOptions(id, { backend: "opencode-acp", model: other });
    } catch (error) {
      return error;
    }
  };
  const stays = "A chat with opencode stays with the provider that it began with, because another one would get all of it. For a model of another provider start a new chat.";
  for (const other of ["openai/gpt-x", "openrouter/anthropic/claude-x", "anthropic-2/claude-x"]) {
    expect([other, refusal(other)]).toEqual([other, new SessionOptionError("model", stays)]);
  }
  expect(refusal(undefined)).toEqual(new SessionOptionError("model", "opencode takes no model by itself. Pick one for this chat."));
  for (const backend of ["claude-acp", "codex-acp", "native:anthropic/claude-x"]) {
    expect(() => manager.setOptions(id, { backend })).toThrow("stays on its harness and provider");
  }
  await manager.prompt(id, go(id));
  expect(used).toEqual([model, "anthropic/claude-y", "anthropic/claude-y"]);
  expect(manager.get(id)).toMatchObject({ backend: "opencode-acp", model: "anthropic/claude-y", effort: "high" });
  expect(store.replayKinds(id, ["options_changed"]).map(({ payload }) => payload)).toEqual([
    { backend: "opencode-acp", model: "anthropic/claude-y", effort: "high", by: "human" },
  ]);
});
