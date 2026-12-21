import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PromptRequest, PromptResponse, RequestPermissionResponse } from "@agentclientprotocol/sdk";
import type { EventRecord } from "@aaroncx/protocol";
import { type BackendHooks, type SessionBackend, type SessionChange, type SessionClient, SessionManager } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { chunk } from "./fixtures/log-events.ts";

/**
 * SessionManager.watch and observe (decision record 0014, milestone 3a): a reader of a log that is never a
 * client, and the changes of every session for the phone's list.
 */

let dirs: string[] = [];
let stores: SessionStore[] = [];

afterEach(() => {
  for (const store of stores) {
    store.close();
  }
  stores = [];
  for (const dir of dirs) {
    rmSync(dir, { recursive: true, force: true });
  }
  dirs = [];
});

class Backend implements SessionBackend {
  turns: Array<{ resolve: (response: PromptResponse) => void; reject: (error: Error) => void }> = [];
  closed = false;
  constructor(readonly hooks: BackendHooks) {}
  prompt(_params: PromptRequest): Promise<PromptResponse> {
    return new Promise((resolve, reject) => this.turns.push({ resolve, reject }));
  }
  async cancel(): Promise<void> {}
  async close(): Promise<void> {
    this.closed = true;
  }
}

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "monad-watch-"));
  dirs.push(dir);
  const store = new SessionStore({ dbPath: join(dir, "monad.db"), index: false });
  stores.push(store);
  const backends: Backend[] = [];
  const manager = new SessionManager({
    store,
    createBackend: (_record, hooks) => {
      const backend = new Backend(hooks);
      backends.push(backend);
      return backend;
    },
  });
  return { store, manager, backends };
}

const ask = (sessionId: string, toolCallId: string) => ({
  sessionId,
  toolCall: { toolCallId, title: "Run tests", kind: "execute" as const },
  options: [
    { optionId: "allow", name: "Allow", kind: "allow_once" as const },
    { optionId: "reject", name: "Reject", kind: "reject_once" as const },
  ],
});

function prompt(sessionId: string): PromptRequest {
  return { sessionId, prompt: [{ type: "text", text: "go" }] };
}

describe("watch", () => {
  test("the backlog and the listener meet without a gap or a double, while the log grows", async () => {
    const { manager, backends, store } = setup();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0] as Backend;
    for (let word = 0; word < 1200; word += 1) {
      backend.hooks.onUpdate(chunk(record.id, `w${word} `) as never);
    }
    const seen: number[] = [];
    const watch = manager.watch(record.id, 0, (event) => seen.push(event.seq));
    // Words that arrive while the backlog is read, batch by batch.
    let written = 0;
    const backlog: number[] = [];
    for (const batch of watch.backlog(100)) {
      backlog.push(...batch.map((event) => event.seq));
      backend.hooks.onUpdate(chunk(record.id, `late ${written++} `) as never);
    }
    expect(backlog.at(-1)).toBe(watch.through);
    const all = store.eventsAfter(record.id, 0, Number.MAX_SAFE_INTEGER, 100_000).map((event) => event.seq);
    expect([...backlog, ...seen]).toEqual(all);
    watch.close();
    backend.hooks.onUpdate(chunk(record.id, "after the close") as never);
    expect(seen).toHaveLength(written);
  });

  test("replays only what it asked for", async () => {
    const { manager, store } = setup();
    const record = await manager.create({ cwd: "/tmp/repo" });
    for (let index = 0; index < 5; index += 1) {
      manager.appendEvent(record.id, "update", chunk(record.id, `${index}`));
    }
    const third = store.eventsAfter(record.id, 0, Number.MAX_SAFE_INTEGER, 100)[2] as { seq: number };
    const watch = manager.watch(record.id, third.seq, () => {});
    expect([...watch.backlog()].flat().map((event) => event.seq)).toEqual(
      store.eventsAfter(record.id, third.seq, Number.MAX_SAFE_INTEGER, 100).map((event) => event.seq),
    );
    expect([...manager.watch(record.id, watch.through, () => {}).backlog()]).toEqual([]);
    expect(() => manager.watch(Bun.randomUUIDv7(), 0, () => {})).toThrow();
  });

  test("asked for more than the log holds, gets only what comes after that number", async () => {
    const { manager } = setup();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const newest = manager.appendEvent(record.id, "update", chunk(record.id, "last")).seq;
    // A phone's number from another database: past the newest event.
    const seen: number[] = [];
    const watch = manager.watch(record.id, newest + 3, (event) => seen.push(event.seq));
    expect(watch.through).toBe(newest);
    expect([...watch.backlog()]).toEqual([]);
    for (let index = 0; index < 5; index += 1) {
      manager.appendEvent(record.id, "update", chunk(record.id, `${index}`));
    }
    expect(seen).toEqual([newest + 4, newest + 5]);
    watch.close();
  });

  test("is never asked a question, never the most recently active client, and gets no held one", async () => {
    const { manager, backends } = setup();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0] as Backend;
    const asked: string[] = [];
    let answer: (response: RequestPermissionResponse) => void = () => {};
    const client: SessionClient = {
      onEvent: () => {},
      requestPermission: (params) => {
        asked.push(params.toolCall?.toolCallId ?? "");
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    };
    manager.attach(record.id, client);
    const watched: EventRecord[] = [];
    manager.watch(record.id, 0, (event) => watched.push(event));
    // A held question first: nobody is attached who could be asked.
    manager.detach(record.id, client);
    const held = backend.hooks.requestPermission(ask(record.id, "held"));
    expect(manager.openQuestions(record.id)).toBe(1);
    const second = manager.watch(record.id, 0, () => {});
    expect(asked).toEqual([]);
    // A client that attaches is handed it; the watchers before and after never are.
    manager.attach(record.id, client);
    expect(asked).toEqual(["held"]);
    answer({ outcome: { outcome: "selected", optionId: "allow" } });
    await held;
    // A new question goes to the client, not to a watcher that came later.
    manager.watch(record.id, 0, () => {});
    const next = backend.hooks.requestPermission(ask(record.id, "next"));
    expect(asked).toEqual(["held", "next"]);
    expect(manager.openQuestions(record.id)).toBe(1);
    answer({ outcome: { outcome: "selected", optionId: "reject" } });
    await next;
    expect(manager.openQuestions(record.id)).toBe(0);
    expect(watched.map((event) => event.kind)).toEqual([
      "permission_requested",
      "permission_resolved",
      "permission_requested",
      "permission_resolved",
    ]);
    second.close();
  });

  test("outlives the backend and the close, whose closed event it gets", async () => {
    const { manager, backends } = setup();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const watched: string[] = [];
    manager.watch(record.id, 0, (event) => watched.push(event.kind));
    const turn = manager.prompt(record.id, prompt(record.id));
    await Bun.sleep(1);
    (backends[0] as Backend).turns[0]?.reject(new Error("the vendor died"));
    await expect(turn).rejects.toThrow();
    await manager.close(record.id);
    expect(watched).toEqual(["prompt", "error", "closed"]);
    // Written later, by anyone: still there.
    manager.appendEvent(record.id, "update", chunk(record.id, "after the close"));
    expect(watched.at(-1)).toBe("update");
  });

  test("an event appended by a listener while another is handed out comes after it, to everyone", async () => {
    const { manager, store } = setup();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const asked: number[] = [];
    const client: SessionClient = { onEvent: (event) => asked.push(event.seq), requestPermission: async () => ({ outcome: { outcome: "cancelled" } }) };
    manager.attach(record.id, client);
    asked.length = 0;
    let inner: number | undefined;
    let wroteInner = false;
    // The first watcher, and an observer, each write once when they hear the first event.
    const first = manager.watch(record.id, store.newestSeq(record.id), () => {
      if (!wroteInner) {
        wroteInner = true;
        inner = manager.appendEvent(record.id, "update", chunk(record.id, "inner")).seq;
      }
    });
    const seen: number[] = [];
    const second = manager.watch(record.id, store.newestSeq(record.id), (event) => seen.push(event.seq));
    const told: number[] = [];
    let wrote = false;
    const stop = manager.observe((change) => {
      if (change.kind === "event") {
        told.push(change.event.seq);
        if (!wrote) {
          wrote = true;
          manager.appendEvent(record.id, "update", chunk(record.id, "from the observer"));
        }
      }
    });
    const outer = manager.appendEvent(record.id, "update", chunk(record.id, "outer")).seq;
    const all = store.eventsAfter(record.id, outer - 1, Number.MAX_SAFE_INTEGER, 10).map((event) => event.seq);
    expect(all).toHaveLength(3);
    expect(inner).toBe(outer + 1);
    expect(seen).toEqual(all);
    expect(told).toEqual(all);
    expect(asked).toEqual(all);
    first.close();
    second.close();
    stop();
  });

  test("a watch that begins while an appended event waits to be handed out gets it once", async () => {
    const { manager, store } = setup();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const got: number[] = [];
    let opened = false;
    const stop = manager.observe((change) => {
      if (change.kind !== "event" || opened) {
        return;
      }
      opened = true;
      // Appended while this event is handed out: it waits for it. Then a watch begins, from this event on.
      manager.appendEvent(record.id, "update", chunk(record.id, "inner"));
      const watch = manager.watch(record.id, change.event.seq, (event) => got.push(event.seq));
      got.push(...[...watch.backlog()].flat().map((event) => event.seq));
    });
    const outer = manager.appendEvent(record.id, "update", chunk(record.id, "outer")).seq;
    expect(got).toEqual([outer + 1]);
    expect(store.newestSeq(record.id)).toBe(outer + 1);
    stop();
  });

  test("a listener that throws breaks nothing", async () => {
    const { manager } = setup();
    const record = await manager.create({ cwd: "/tmp/repo" });
    const seen: number[] = [];
    manager.watch(record.id, 0, () => {
      throw new Error("a broken watcher");
    });
    manager.watch(record.id, 0, (event) => seen.push(event.seq));
    manager.observe(() => {
      throw new Error("a broken observer");
    });
    expect(() => manager.appendEvent(record.id, "update", chunk(record.id, "x"))).not.toThrow();
    expect(seen).toHaveLength(1);
  });
});

describe("observe", () => {
  test("tells of every event and every change of status, mode, title, marks and questions", async () => {
    const { manager, backends } = setup();
    const changes: SessionChange[] = [];
    const stop = manager.observe((change) => changes.push(change));
    const record = await manager.create({ cwd: "/tmp/repo" });
    const backend = backends[0] as Backend;
    const turn = manager.prompt(record.id, prompt(record.id));
    await Bun.sleep(1);
    const question = backend.hooks.requestPermission(ask(record.id, "q"));
    backend.turns[0]?.resolve({ stopReason: "end_turn" });
    manager.cancel(record.id);
    await question;
    await turn;
    manager.setTitle(record.id, "named");
    await manager.setMode(record.id, "review");
    manager.setMarks(record.id, { pinned: true });
    await Bun.sleep(1);
    stop();
    manager.setMarks(record.id, { archived: true });
    const kinds = changes.map((change) => (change.kind === "event" ? `event:${change.event.kind}` : change.kind));
    expect(kinds).toEqual([
      "event:session_created",
      "event:prompt",
      "status",
      "event:permission_requested",
      "status",
      "questions",
      // The cancel settles the question before the turn's end is written.
      "event:permission_resolved",
      "event:turn_ended",
      "status",
      "status",
      "questions",
      "title",
      "mode",
      "marks",
    ]);
    expect(changes.every((change) => change.sessionId === record.id)).toBe(true);
  });
});
