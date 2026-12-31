import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse } from "@agentclientprotocol/sdk";
import { removeDir } from "../../backends/test/fixtures/remove-dir.ts";
import { PermissionsRefusedError, whyItAsks } from "../src/permissions.ts";
import { BackendSetupError, OLLAMA_MARK, type Receiver, type SessionBackend, SessionManager, SessionOptionError } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { usageOf } from "../src/usage.ts";

/** What the engine does otherwise for Claude Code on a local model than for one with Claude (decision record 0025). */

const closers: Array<() => unknown> = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) {
    await close();
  }
});

const LOCAL = "claude-local:ollama/qwen3:8b";
const phone = { kind: "device", deviceId: "d", name: "Phone" } as const;

/** `answer` is the backend's. */
function open(answer: () => PromptResponse = () => ({ stopReason: "end_turn" }), receiverOf?: (backend: string) => Receiver | undefined) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "monad-claude-local-engine-")));
  closers.push(() => removeDir(dir));
  const store = new SessionStore({ dbPath: join(dir, "monad.db"), index: false });
  closers.push(() => store.close());
  const manager = new SessionManager({
    store,
    receiverOf,
    createBackend: (): SessionBackend => ({
      prompt: async (_params: PromptRequest, beforeSend) => {
        beforeSend();
        return answer();
      },
      cancel: async () => {},
      close: async () => {},
    }),
  });
  closers.push(() => manager.shutdown());
  return { dir, store, manager };
}
const go = (sessionId: string): PromptRequest => ({ sessionId, prompt: [{ type: "text", text: "go" }] });
/** A world in which a test moves a server. */
function world() {
  const at: Record<string, string> = { ollama: "here", studio: "there", anthropic: "company" };
  const receiverOf = (backend: string): Receiver | undefined => {
    const provider = /^[^:]+:([^/]+)/.exec(backend)?.[1] ?? "";
    const mark = at[provider];
    return mark === undefined ? undefined : { mark, ask: `${provider} gets this whole chat.` };
  };
  return { at, receiverOf };
}

test("it is there for a session that a person talks with, and for nothing else", async () => {
  const { dir, manager, store } = open();
  const pr = { repo: "a/b", number: 1, url: "https://example.com", headSha: "h", baseRef: "main", baseSha: "b", title: "t" };
  const only = "A local model in Claude Code is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp.";
  for (const more of [{ mode: "review" as const }, { mode: "fix" as const }, { pr }]) {
    expect(() => manager.createRecord({ cwd: dir, backend: LOCAL, ...more })).toThrow(only);
  }
  expect(store.list()).toEqual([]);
  const { id } = await manager.create({ cwd: dir, backend: LOCAL });
  for (const mode of ["review", "fix"] as const) {
    const refused = await manager.setMode(id, mode).then(() => "switched", (error: Error) => error.message);
    expect(refused).toBe(only);
  }
});

test("a chat keeps its model: none of Claude's, none of monad's own loop and no other local one", async () => {
  const { receiverOf } = world();
  const { dir, manager } = open(undefined, receiverOf);
  const { id } = await manager.create({ cwd: dir, backend: LOCAL });
  const others = ["claude-acp", "claude-local:ollama/other", "claude-local:studio/qwen3:8b", "native:ollama/qwen3:8b"];
  for (const backend of others) {
    expect(() => manager.setOptions(id, { backend }, phone, receiverOf(backend))).toThrow("stays on its harness and provider");
  }
  expect(() => manager.setOptions(id, { backend: LOCAL, model: "other" })).toThrow(
    new SessionOptionError("model", "A chat with a local model in Claude Code stays with that model. For another one start a new chat."),
  );
  for (const backend of ["claude-acp", "native:ollama/qwen3:8b"]) {
    const other = await manager.create({ cwd: dir, backend });
    expect(() => manager.setOptions(other.id, { backend: LOCAL }, phone, receiverOf(LOCAL))).toThrow("stays on its harness and provider");
  }
  expect(manager.setOptions(id, { backend: LOCAL })).toBe("same");
});

test("who gets the chat is written down as it begins, and with each message, as for monad's own loop", async () => {
  const { at, receiverOf } = world();
  const { dir, manager, store } = open(undefined, receiverOf);
  const { id } = await manager.create({ cwd: dir, backend: LOCAL });
  expect([...store.agreed(id)]).toEqual([["ollama", "here"]]);
  expect(store.providersInUse()).toEqual({ backends: [], providers: ["ollama"] });
  // The person at the computer set another address between two messages.
  at.ollama = "elsewhere";
  await manager.prompt(id, go(id));
  expect([...store.agreed(id)]).toEqual([["ollama", "elsewhere"]]);
  // Their address is gone, by a file that is lost say, and the name leads to the server of this computer by itself.
  at.ollama = OLLAMA_MARK;
  const refused = await manager.prompt(id, go(id)).then(() => "sent", (error: Error) => error.message);
  expect(refused).toContain("nobody agreed that this chat goes to");
  expect(() => manager.setOptions(id, { backend: LOCAL })).toThrow(expect.objectContaining({ code: "agreement_needed" }));
  expect(manager.setOptions(id, { backend: LOCAL }, phone, receiverOf(LOCAL))).toBe("agreed");
  await manager.prompt(id, go(id));
});

test("a message that waits says what sends it: its own model again, since no other one can be chosen, and a new message where the server is off", async () => {
  const { at, receiverOf } = world();
  let off: string | undefined;
  const { dir, manager, store } = open(() => {
    if (off !== undefined) {
      throw new BackendSetupError(off, off);
    }
    return { stopReason: "end_turn" };
  }, receiverOf);
  const { id } = await manager.create({ cwd: dir, backend: LOCAL });
  const errors = () => store.replayKinds(id, ["error"]).map(({ payload }) => (payload as { message: string }).message);
  const answers = () => store.replayKinds(id, ["turn_ended"]).length;
  const until = async (condition: () => boolean) => {
    while (!condition()) {
      await Bun.sleep(1);
    }
  };
  const send = (promptId: string) => manager.submit(id, { promptId, text: "go", deviceId: "d", signed: true });

  at.ollama = OLLAMA_MARK; // The address in the settings is gone, so the name leads to this computer by itself.
  send("moved");
  await until(() => errors().length === 1);
  expect(errors()).toEqual([
    "Nobody has agreed yet that ollama gets this chat as it is set up now. To agree, choose its model again. The message waits: choose its model again, and it is sent.",
  ]);
  expect(manager.setOptions(id, { backend: LOCAL }, phone, receiverOf(LOCAL))).toBe("agreed");
  await until(() => answers() === 1);

  // What monad says of a server ends with a full stop already.
  off = "The server ollama on the computer does not answer. Start it there.";
  send("off");
  await until(() => errors().length === 2);
  expect(errors()[1]).toBe(`${off} The message was not sent. It waits: send a message, and both are sent.`);
  off = undefined;
  send("again");
  await until(() => answers() === 3);
});

test("it always asks, and says so in either way to have it ask no more", () => {
  const best = { mode: "interactive", trust: "trusted", registered: true, allowed: true, canDecide: true } as const;
  for (const wanted of ["skip", "auto"] as const) {
    expect(whyItAsks(wanted, { ...best, backend: LOCAL })).toBe("harness_cannot");
    // No other folder would help.
    expect(whyItAsks(wanted, { ...best, backend: LOCAL, origin: "chat", registered: false, canDecide: undefined })).toBe("harness_cannot");
    expect(new PermissionsRefusedError("harness_cannot", wanted, LOCAL).message).toBe("A local model in Claude Code always asks.");
  }
  expect(new PermissionsRefusedError("harness_cannot", "auto", "codex-acp").message).toBe("Only Claude Code can decide by itself in monad so far.");
});

test("what a turn used is counted under the model's name, whatever name Claude Code has for it", async () => {
  const row = (model: string, input: number) => ({ model, token_count: { inputTokens: input, cachedInputTokens: 3, outputTokens: 2 } });
  const { dir, manager, store } = open(() => ({ stopReason: "end_turn", _meta: { quota: { model_usage: [row("claude-sonnet-5-6", 10), row("qwen3:8b", 5)] } } }));
  const { id } = await manager.create({ cwd: dir, backend: LOCAL });
  await manager.prompt(id, go(id));
  const [entry, ...more] = usageOf(store.turnEnds(new Date(0), new Date(Date.now() + 1000)), (each) => store.promptsRunOn(each));
  expect(more).toEqual([]);
  expect(entry).toMatchObject({ backend: LOCAL, model: "qwen3:8b", tokens: { input: 21, cached: 6, output: 4, turns: 1, unknownTurns: 0 } });
});
