import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { type BackendFactory, type OpenQuestion, questionCard, SessionManager, SessionStore } from "@aaroncx/engine";
import type { ErrorPayload, QuestionCard, SessionRecord } from "@aaroncx/protocol";
import { type CodexBackendOptions, createBackendFactory, createCodexBackend } from "../../src/index.ts";
import { type CodexBench, THIS_KIND, within } from "./codex.ts";

/**
 * monad's own session manager with the pinned Codex behind it, for tests: everything between a person's message and the disk
 * is what a monadd has. The person is this program, which answers each question as a phone does, by its card.
 */

export interface CodexMonad {
  manager: SessionManager;
  store: SessionStore;
  /** A session in the bench's folder. */
  open(more?: Partial<SessionRecord>): Promise<string>;
  /** Sends a message as a phone does, and gives its id. */
  send(id: string, text: string): string;
  /** The question that waits, once one does. */
  question(id: string): Promise<{ key: string; card: QuestionCard; params: RequestPermissionRequest; isCurrent: () => boolean }>;
  /** Waits for a question and answers it. `words`: what a phone sends along with a no. */
  answer(id: string, kind: "allow_once" | "reject_once", words?: string): Promise<QuestionCard>;
  /** Waits until no turn runs. */
  idle(id: string): Promise<void>;
  /** What the log has of these kinds, each as its kind and what a person reads of it. */
  told(id: string): string[];
  /** Of the errors in the log those that say of themselves that nothing failed, as `told` has them. */
  notices(id: string): string[];
  /** The updates of the log. */
  updates(id: string): Array<Record<string, any>>;
  /** Ends this monad as a monadd that stops does. */
  stop(): Promise<void>;
}

let messages = 0;

export function codexMonad(bench: CodexBench, { idleEndMs, db, ...codexOptions }: { idleEndMs?: number; db?: string } & CodexBackendOptions = {}): CodexMonad {
  const other = () => {
    throw new Error("no other harness runs here");
  };
  const codex = createCodexBackend({ env: bench.env, testServer: bench.model.url, passedOn: [THIS_KIND], stderr: "ignore", ...codexOptions });
  return monadWith(bench, createBackendFactory({ claude: other, native: other, opencode: other, codex }), { idleEndMs, db });
}

/** The same with any backend behind it, by whatever name its sessions have. */
export function monadWith(
  bench: Pick<CodexBench, "root" | "repo">,
  createBackend: BackendFactory,
  { idleEndMs = 0, db = "monad.db" }: { idleEndMs?: number; db?: string } = {},
): CodexMonad {
  const store = new SessionStore({ dbPath: join(bench.root, db), index: false });
  const manager = new SessionManager({ store, idleEndMs, createBackend });
  const waiting = (id: string): OpenQuestion | undefined => manager.questions().find(({ sessionId }) => sessionId === id);
  const until = (what: string, ready: () => unknown) =>
    within(what, (async () => {
      while (!ready()) {
        await Bun.sleep(5);
      }
    })());
  const question: CodexMonad["question"] = async (id) => {
    await until("a question", () => waiting(id) !== undefined || !manager.inTurn(id));
    const open = waiting(id);
    if (open === undefined) {
      throw new Error(`the turn ended without a question: ${JSON.stringify(store.replay(id).slice(-3))}`);
    }
    const { card, isCurrent } = questionCard(open.params, store.get(id)?.cwd ?? "");
    return { key: open.key, card, params: open.params, isCurrent };
  };
  return {
    manager,
    store,
    open: async (more = {}) => (await manager.create({ cwd: bench.repo, backend: "codex-acp", ...more })).id,
    send(id, text) {
      messages += 1;
      const promptId = `message-${messages}`;
      manager.submit(id, { promptId, text, deviceId: "phone", signed: true });
      return promptId;
    },
    question,
    async answer(id, kind, words) {
      const { key, card } = await question(id);
      const choice = card.choices.find((each) => each.kind === kind);
      manager.answerQuestion(key, choice?.id ?? "", { kind: "device", deviceId: "phone", name: "Phone" });
      if (words !== undefined) {
        manager.submit(id, { promptId: `words of ${key}`, text: words, deviceId: "phone", signed: true, withDenial: true });
      }
      return card;
    },
    idle: (id) => until("the end of the turn", () => !manager.inTurn(id)),
    told: (id) =>
      store.replayKinds(id, ["prompt", "turn_ended", "error"]).map(({ kind, payload }) => {
        const { prompt, stopReason, message } = payload as { prompt?: Array<{ text: string }>; stopReason?: string; message?: string };
        return `${kind}: ${prompt?.[0]?.text ?? stopReason ?? message}`;
      }),
    notices: (id) =>
      store.replayKinds(id, ["error"]).flatMap(({ payload }) => {
        const { message, notice } = payload as ErrorPayload;
        return notice ? [`error: ${message}`] : [];
      }),
    updates: (id) => store.replayKinds(id, ["update"]).map(({ payload }) => (payload as { update: Record<string, any> }).update),
    async stop() {
      await manager.shutdown();
      store.close();
    },
  };
}
