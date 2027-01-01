import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { type BackendFactory, type OpenQuestion, questionCard, SessionManager, type SessionManagerOptions, SessionStore } from "@aaroncx/engine";
import type { ErrorPayload, Permissions, QuestionCard, SessionRecord } from "@aaroncx/protocol";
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
  /** Sends a message as a phone does, and gives its id. It is signed for who says yes in the session now, unless `signedFor` says another word. */
  send(id: string, text: string, signedFor?: Permissions): string;
  /** A phone that the computer allows it chooses that nothing asks in a session. */
  nothingAsks(id: string): void;
  /** The questions of the log that have an answer: the title of each, and who gave it. */
  answered(id: string): Array<[title: string, by: string]>;
  /** The question that waits, once one does. */
  question(id: string): Promise<{ key: string; card: QuestionCard; params: RequestPermissionRequest; isCurrent: () => boolean }>;
  /** Waits for a question and answers it. `words`: what a phone sends along with a no. */
  answer(id: string, kind: "allow_once" | "reject_once", words?: string): Promise<QuestionCard>;
  /** Waits until no turn runs. */
  idle(id: string): Promise<void>;
  /** The messages, the ends of the turns and the errors in the log, each as its kind and what a person reads of it. An error that says of itself that nothing failed is a `notice`. */
  told(id: string): string[];
  /** The updates of the log. */
  updates(id: string): Array<Record<string, any>>;
  /** Ends this monad as a monadd that stops does. */
  stop(): Promise<void>;
}

/** Waits until something is so. `what` stands in the error where that never comes. */
export const until = (what: string, ready: () => unknown): Promise<void> =>
  within(what, (async () => {
    while (!ready()) {
      await Bun.sleep(5);
    }
  })());

let messages = 0;

export function codexMonad(bench: CodexBench, { idleEndMs, db, ...codexOptions }: { idleEndMs?: number; db?: string } & CodexBackendOptions = {}): CodexMonad {
  const other = () => {
    throw new Error("no other harness runs here");
  };
  const codex = createCodexBackend({ env: bench.env, testServer: bench.model.url, passedOn: [THIS_KIND], stderr: "ignore", ...codexOptions });
  return monadWith(bench, createBackendFactory({ claude: other, claudeLocal: other, native: other, opencode: other, codex }), { idleEndMs, db });
}

/** The same with any backend behind it, by whatever name its sessions have. */
export function monadWith(
  bench: Pick<CodexBench, "root" | "repo">,
  createBackend: BackendFactory,
  { idleEndMs = 0, db = "monad.db", ...options }: { db?: string } & Pick<Partial<SessionManagerOptions>, "idleEndMs" | "next" | "receiverOf"> = {},
): CodexMonad {
  const store = new SessionStore({ dbPath: join(bench.root, db), index: false });
  const manager = new SessionManager({ store, idleEndMs, createBackend, env: { ...process.env, MONAD_HOME: bench.root }, ...options });
  // As where the folder is registered and the computer allows every phone every word.
  manager.judgePermissions(() => ({ registered: true, allowed: true }));
  const waiting = (id: string): OpenQuestion | undefined => manager.questions().find(({ sessionId }) => sessionId === id);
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
    send(id, text, signedFor = manager.permissionsOf(id).permissions) {
      messages += 1;
      const promptId = `message-${messages}`;
      manager.submit(id, { promptId, text, deviceId: "phone", signed: true, permissions: signedFor });
      return promptId;
    },
    nothingAsks: (id) => void manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" }),
    answered(id) {
      const rows = store.replayKinds(id, ["permission_requested", "permission_resolved"]).map(({ payload }) => payload as Record<string, any>);
      const by = new Map(rows.flatMap((row) => (row.by === undefined ? [] : [[row.requestSeq, row.by]])));
      return store.replayKinds(id, ["permission_requested"]).flatMap(({ seq, payload }): Array<[string, string]> => {
        const who = by.get(seq);
        return who === undefined ? [] : [[(payload as RequestPermissionRequest).toolCall.title ?? "", who]];
      });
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
        const { prompt, stopReason, message, notice } = payload as { prompt?: Array<{ text: string }>; stopReason?: string } & Partial<ErrorPayload>;
        return `${notice ? "notice" : kind}: ${prompt?.[0]?.text ?? stopReason ?? message}`;
      }),
    updates: (id) => store.replayKinds(id, ["update"]).map(({ payload }) => (payload as { update: Record<string, any> }).update),
    async stop() {
      await manager.shutdown();
      store.close();
    },
  };
}
