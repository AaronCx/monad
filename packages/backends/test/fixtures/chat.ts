import { join } from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { type SessionClient, SessionManager, SessionStore, type SubmittedPrompt } from "@aaroncx/engine";
import type { EventKind, SessionRecord } from "@aaroncx/protocol";
import { type ClaudeBackendOptions, createClaudeBackend, resolveClaudeAgentBin } from "../../src/index.ts";
import { type FakeModelApi, fakeModelApi, type ToolCall, vendorEnv } from "./real-vendor.ts";
import { closeVendor, type Place } from "./vendor-turn.ts";

/** A session of the pinned Claude Code behind monad's own session manager and policy, with a phone that writes and one person who is asked. */

export const PHONE = { kind: "device", deviceId: "phone", name: "Phone" } as const;

/** A workflow whose script is `lines`. */
export const workflow = (...lines: string[]): ToolCall => ({
  name: "Workflow",
  input: { script: ["export const meta = { name: 'w', description: 'w', phases: [] }", ...lines, ""].join("\n") },
});

/** A command of one of its agents, whose words are HELPER. */
export const helpers = (command: string): ToolCall => ({ name: "Bash", input: { command, description: "d" }, in: "HELPER" });

/** What the person says to a question: "later" leaves it open. */
export type Answer = "yes" | "no" | "later";

export interface ChatOptions {
  answer?: Answer | ((title: string) => Answer);
  /** Where the session begins, in place of the place's own folder. */
  record?: Partial<Pick<SessionRecord, "cwd" | "trust" | "mode" | "model" | "effort">>;
  backend?: Partial<ClaudeBackendOptions>;
  env?: Record<string, string | undefined>;
  idleEndMs?: number;
  /** monad's own folder. */
  stateDir?: string;
}

export async function chat(place: Place, calls: ToolCall[], { answer = "yes", record, backend, env, idleEndMs = 0, stateDir = join(place.root, "monad-home") }: ChatOptions = {}) {
  const api: FakeModelApi = fakeModelApi(calls);
  const asked: RequestPermissionRequest[] = [];
  const person: SessionClient = {
    onEvent() {},
    requestPermission: (request) => {
      asked.push(request);
      const says = typeof answer === "string" ? answer : answer(request.toolCall.title ?? "");
      const option = request.options.find(({ kind }) => kind === (says === "yes" ? "allow_once" : "reject_once"));
      return says === "later" ? new Promise(() => {}) : Promise.resolve({ outcome: { outcome: "selected", optionId: option?.optionId as string } });
    },
  };
  const begin = () => {
    const store = new SessionStore({ dbPath: join(place.root, "monad.db"), index: false });
    const manager = new SessionManager({
      store,
      createBackend: createClaudeBackend({
        command: [process.execPath, resolveClaudeAgentBin()],
        env: { ...vendorEnv(place.home, api), CLAUDE_CODE_EXECUTABLE: place.vendor, ...env },
        stderr: "ignore",
        stateDir,
        ...backend,
      }),
      env: { MONAD_HOME: stateDir },
      idleEndMs,
    });
    manager.judgePermissions(() => ({ registered: true, allowed: true }));
    return { store, manager };
  };
  let { store, manager } = begin();
  const { id } = await manager.create({ cwd: place.cwd, trust: "trusted", ...record });
  manager.attach(id, person);
  const log = (...kinds: EventKind[]) => store.replayKinds(id, kinds);
  const until = async (done: () => boolean) => {
    while (!done()) {
      await Bun.sleep(10);
    }
  };
  return {
    api,
    /** What the person was asked, in order. */
    asked,
    titles: () => asked.map(({ toolCall }) => toolCall.title),
    until,
    id,
    log,
    manager: () => manager,
    store: () => store,
    submit: (promptId: string, more: Partial<SubmittedPrompt> = {}) => manager.submit(id, { promptId, text: promptId, deviceId: PHONE.deviceId, signed: true, ...more }),
    async send(promptId: string, more: Partial<SubmittedPrompt> = {}) {
      this.submit(promptId, more);
      await until(() => !manager.inTurn(id));
    },
    errors: () => log("error").map(({ payload }) => (payload as { message: string }).message),
    /**
     * The log in words, in order: each message, each question with who answered it, what Claude said, and how each answer ended. The fake
     * model says "ok" at the end of all that it does.
     */
    story: () =>
      log("prompt", "permission_requested", "permission_resolved", "update", "turn_ended", "error").flatMap(({ kind, payload }) => {
        const { prompt, toolCall, by, update, stopReason, message } = payload as {
          prompt?: Array<{ text: string }>;
          toolCall?: { title?: string; name?: string };
          by?: string;
          update?: { sessionUpdate: string; content?: { text?: string } };
          stopReason?: string;
          message?: string;
        };
        switch (kind) {
          case "prompt":
            return `message ${prompt?.[0]?.text}`;
          case "permission_requested":
            return `asks ${toolCall?.name}`;
          case "permission_resolved":
            return `by ${by}`;
          case "update":
            return update?.sessionUpdate === "agent_message_chunk" ? `says ${update.content?.text}` : [];
          case "turn_ended":
            return `ends ${stopReason}`;
          default:
            return `error ${message}`;
        }
      }),
    /** monadd ends and starts again, on the same database. */
    async again() {
      await closeVendor(place, () => manager.shutdown());
      store.close();
      ({ store, manager } = begin());
      manager.recoverStates();
      manager.attach(id, person);
    },
    close: async () => {
      await closeVendor(place, () => manager.shutdown());
      store.close();
      api.stop();
    },
  };
}
