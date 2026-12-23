import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  RequestPermissionRequest,
  RequestPermissionResponse,
  SessionNotification,
} from "@agentclientprotocol/sdk";
import { type BackendFactory, type QueueVerdict, type SessionClient, SessionManager, SessionStore } from "@aaroncx/engine";
import type { BackendId, EventRecord } from "@aaroncx/protocol";
import { removeDir } from "./fixtures/remove-dir.ts";

/**
 * What every backend must do, whatever serves the session, so that no client can tell one from another.
 * The backend must answer a prompt containing "hello" with at least one agent_message_chunk, and one
 * containing "perm" by asking permission once for a call of its own.
 */
export function describeBackendContract(name: string, makeFactory: (dir: string) => BackendFactory, backend: BackendId) {
  describe(`backend contract: ${name}`, () => {
    const managers: SessionManager[] = [];
    let store: SessionStore;
    let dir: string;

    function start(): { manager: SessionManager; sent: SessionNotification[] } {
      const factory = makeFactory(dir);
      const sent: SessionNotification[] = [];
      const manager = new SessionManager({
        store,
        createBackend: (record, hooks, signal) =>
          factory(
            record,
            {
              ...hooks,
              onUpdate: (params) => {
                sent.push(structuredClone(params));
                hooks.onUpdate(params);
              },
            },
            signal,
          ),
      });
      managers.push(manager);
      return { manager, sent };
    }

    async function open() {
      dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-contract-")));
      store = new SessionStore({ dbPath: ":memory:" });
      const started = start();
      return { ...started, id: (await started.manager.create({ cwd: dir, backend })).id };
    }

    afterEach(async () => {
      for (const manager of managers.splice(0)) {
        await manager.shutdown();
      }
      store.close();
      await removeDir(dir);
    });

    const text = (sessionId: string, said: string) => ({ sessionId, prompt: [{ type: "text" as const, text: said }] });
    const allow = async ({ options }: RequestPermissionRequest): Promise<RequestPermissionResponse> => {
      const optionId = options.find(({ kind }) => kind === "allow_once")?.optionId as string;
      return { outcome: { outcome: "selected", optionId } };
    };
    const recorder = () => {
      const events: EventRecord[] = [];
      const requests: RequestPermissionRequest[] = [];
      const client: SessionClient = {
        onEvent: (event) => events.push(event),
        requestPermission: (params) => {
          requests.push(params);
          return allow(params);
        },
      };
      return { client, events, requests };
    };
    const updatesIn = (events: EventRecord[]) =>
      events.filter(({ kind }) => kind === "update").map(({ payload }) => payload as SessionNotification);

    test("every update is logged verbatim, under monad's session id", async () => {
      const { manager, sent, id } = await open();
      expect((await manager.prompt(id, text(id, "hello"))).stopReason).toBe("end_turn");
      const logged = updatesIn(store.replay(id));
      expect(logged).toEqual(sent);
      expect(logged.map(({ update }) => update.sessionUpdate)).toContain("agent_message_chunk");
      expect(logged.every(({ sessionId }) => sessionId === id)).toBe(true);
      expect(store.replay(id).at(-1)).toMatchObject({ kind: "turn_ended", payload: { stopReason: "end_turn" } });
    });

    test("two subscribers see the same events in the same order", async () => {
      const { manager, id } = await open();
      const [a, b] = [recorder(), recorder()];
      manager.attach(id, a.client);
      manager.attach(id, b.client);
      await manager.prompt(id, text(id, "hello"), a.client);
      expect(a.events.length).toBeGreaterThanOrEqual(3);
      expect(a.events).toEqual(b.events);
      const seqs = a.events.map(({ seq }) => seq);
      expect(seqs.toSorted((x, y) => x - y)).toEqual(seqs);
    });

    test("a question goes to the active client once, and both sides are logged", async () => {
      const { manager, id } = await open();
      const [idle, active] = [recorder(), recorder()];
      manager.attach(id, idle.client);
      manager.attach(id, active.client);
      expect((await manager.prompt(id, text(id, "perm please"), active.client)).stopReason).toBe("end_turn");
      expect(idle.requests).toEqual([]);
      expect(active.requests).toHaveLength(1);
      const events = store.replay(id);
      const requested = events.filter(({ kind }) => kind === "permission_requested");
      expect(requested.map(({ payload }) => payload)).toEqual(active.requests);
      expect(active.requests[0]?.sessionId).toBe(id);
      const { outcome } = await allow(active.requests[0] as RequestPermissionRequest);
      const resolved = events.filter(({ kind }) => kind === "permission_resolved");
      const toolCallId = active.requests[0]?.toolCall.toolCallId;
      expect(resolved.map(({ payload }) => payload)).toMatchObject([{ outcome, by: "human", toolCallId }]);
    });

    // What a phone's message was judged by as its turn began can be old by the time that the backend sends it. So each asks
    // again as it does (SessionBackend.prompt), and only this says that it does.
    test.each(["hold", "withdraw"] as const)("a message that may not go out as it is sent reaches nobody, and the next one is answered: %s", async (verdict) => {
      const { manager, id } = await open();
      let now: QueueVerdict = verdict;
      manager.gateQueue(() => now);
      const submit = async (promptId: string) => {
        manager.submit(id, { promptId, text: `say ${promptId}`, deviceId: "device-1" });
        while (manager.inTurn(id)) {
          await Bun.sleep(5);
        }
        const events = store.replay(id);
        const answers = updatesIn(events).filter(({ update }) => update.sessionUpdate === "agent_message_chunk");
        const ends = events.filter(({ kind }) => kind === "turn_ended" || kind === "error");
        const said = answers.map(({ update }) => (update as { content: { text: string } }).content.text).join("");
        return [["p1", "p2"].filter((each) => said.includes(each)), ends.map(({ kind, payload }) => (kind === "error" ? kind : (payload as { stopReason: string }).stopReason))];
      };
      const end = verdict === "hold" ? "error" : "cancelled";
      expect(await submit("p1")).toEqual([[], [end]]);
      expect(manager.queue(id)).toMatchObject(verdict === "hold" ? { held: true, prompts: [{ promptId: "p1" }] } : { held: false, prompts: [] });
      now = "start";
      // Each answer names what its agent was told, so it would say that the first one reached it with the second.
      const went = verdict === "hold" ? [["p1", "p2"], [end, "end_turn", "end_turn"]] : [["p2"], [end, "end_turn"]];
      expect(await submit("p2")).toEqual(went);
    });

    test("starting the backend again for a session it knows appends nothing of its own", async () => {
      const { manager, id } = await open();
      const kindsOf = async (by: SessionManager) => {
        const before = store.replay(id).length;
        await by.prompt(id, text(id, "hello"));
        const added = store.replay(id).slice(before);
        return added.map(({ kind, payload }) => (payload as { update?: { sessionUpdate: string } }).update?.sessionUpdate ?? kind);
      };
      await kindsOf(manager);
      const live = await kindsOf(manager);
      await manager.shutdown();
      expect(await kindsOf(start().manager)).toEqual(live);
    });

    test("a question nobody is there for is held, and whoever attaches answers it", async () => {
      const { manager, id } = await open();
      const turn = manager.prompt(id, text(id, "perm please"));
      const deadline = Date.now() + 5000;
      while (manager.get(id)?.status !== "waiting_for_permission" && Date.now() < deadline) {
        await Bun.sleep(5);
      }
      expect(manager.get(id)?.status).toBe("waiting_for_permission");
      const late = recorder();
      expect(manager.attach(id, late.client).pendingPermissions).toHaveLength(1);
      expect((await turn).stopReason).toBe("end_turn");
      expect(late.requests).toHaveLength(1);
      expect(manager.get(id)?.status).toBe("idle");
    });
  });
}
