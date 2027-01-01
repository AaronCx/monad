import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, SessionStore } from "@aaroncx/engine";
import type { SessionRecord } from "@aaroncx/protocol";
import { createControlHandler } from "../src/control.ts";

/**
 * PATCH /v1/sessions/<id> (monad Link phase 1) and POST /v1/sessions/<id>/back against the control handler
 * in process: a real store and manager, no daemon, no backend. Bearer auth
 * sits in the transport in front of this handler and is covered by the
 * integration tests; this file is about the routes themselves.
 */

let dir: string;
let store: SessionStore;
let manager: SessionManager;
let server: Server;
let base: string;
/** What a start of a vendor comes to. There is none in these tests. */
let start: (signal: AbortSignal) => Promise<never>;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "monad-control-"));
  start = () => Promise.reject(new Error("no backend in this test"));
  store = new SessionStore({ dbPath: join(dir, "monad.db") });
  manager = new SessionManager({
    store,
    createBackend: (_record, _hooks, signal) => start(signal),
  });
  server = createServer(createControlHandler({ manager, version: "test", startedAt: new Date(), requestShutdown: () => {} }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function newSession(): SessionRecord {
  const record = manager.createRecord({ cwd: dir });
  store.append(record.id, "prompt", {
    sessionId: record.id,
    prompt: [{ type: "text", text: "Fix the scroll clamp\nplease" }],
  });
  return record;
}

async function patch(id: string, body: unknown): Promise<Response> {
  return await fetch(`${base}/v1/sessions/${id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

describe("PATCH /v1/sessions/<id>", () => {
  test("a prompt-derived title is shown in the session list", async () => {
    const record = newSession();
    const { sessions } = (await (await fetch(`${base}/v1/sessions`)).json()) as {
      sessions: SessionRecord[];
    };
    expect(sessions.find((s) => s.id === record.id)).toMatchObject({
      title: "Fix the scroll clamp",
      titleSource: "prompt",
    });
  });

  test("sets a manual title, one line, and later prompts do not replace it", async () => {
    const record = newSession();
    const updatedAt = store.get(record.id)?.updatedAt;
    const response = await patch(record.id, { title: "  kestrel\n scrolling  " });
    expect(response.status).toBe(200);
    const { session } = (await response.json()) as { session: SessionRecord };
    expect(session).toMatchObject({ id: record.id, title: "kestrel scrolling", titleSource: "manual" });
    expect(session.updatedAt).toBe(updatedAt ?? "");

    store.append(record.id, "prompt", {
      sessionId: record.id,
      prompt: [{ type: "text", text: "another ask" }],
    });
    expect(store.get(record.id)?.title).toBe("kestrel scrolling");
    // One that shows nothing, or something else than it says, is not taken as it is.
    expect((await patch(record.id, { title: "\u202e\u0007" })).status).toBe(400);
    const turned = await patch(record.id, { title: "\u202egnp.exe" });
    expect(((await turned.json()) as { session: SessionRecord }).session.title).toBe("gnp.exe");
  });

  test("null drops the manual title and re-derives from the first prompt", async () => {
    const record = newSession();
    await patch(record.id, { title: "temporary" });
    const response = await patch(record.id, { title: null });
    expect(response.status).toBe(200);
    const { session } = (await response.json()) as { session: SessionRecord };
    expect(session).toMatchObject({ title: "Fix the scroll clamp", titleSource: "prompt" });
  });

  test("bad bodies are 400, unknown sessions 404, other methods and paths refused", async () => {
    const record = newSession();
    expect((await patch(record.id, "{not json")).status).toBe(400);
    expect((await patch(record.id, { title: "" })).status).toBe(400);
    expect((await patch(record.id, { title: "x".repeat(201) })).status).toBe(400);
    expect((await patch(record.id, { title: "ok", mode: "fix" })).status).toBe(400);
    expect((await patch(record.id, {})).status).toBe(400);
    expect((await patch(Bun.randomUUIDv7(), { title: "x" })).status).toBe(404);
    expect((await patch("not-a-session", { title: "x" })).status).toBe(404);
    const nested = await fetch(`${base}/v1/sessions/${record.id}/extra`, {
      method: "PATCH",
      body: JSON.stringify({ title: "x" }),
    });
    expect(nested.status).toBe(404);
    const put = await fetch(`${base}/v1/sessions/${record.id}`, { method: "PUT", body: "{}" });
    expect(put.status).toBe(405);
    expect(store.get(record.id)?.title).toBe("Fix the scroll clamp");
  });
});

describe("POST /v1/sessions/<id>/back", () => {
  const back = async (id: string, body: unknown = {}) => {
    const response = await fetch(`${base}/v1/sessions/${id}/back`, { method: "POST", body: typeof body === "string" ? body : JSON.stringify(body) });
    return [response.status, await response.json()];
  };
  /** A session that began with Claude and that Codex has since a limit. */
  const stoodIn = (): string => {
    const { id } = manager.createRecord({ cwd: dir, backend: "claude-acp" });
    store.append(id, "error", { message: "Codex goes on here." }, () => store.next.passOn(id, { was: { backend: "claude-acp" }, to: { backend: "codex-acp" } }));
    return id;
  };

  test("gives the session back to the AI that it began with, once", async () => {
    const id = stoodIn();
    expect(await back(id)).toEqual([200, { changed: true }]);
    expect([store.get(id)?.backend, store.replay(id).at(-1)?.payload]).toMatchObject(["claude-acp", { message: "Claude goes on here from your next message. It hears what Codex did.", handover: { why: "back" } }]);
    const events = store.newestSeq(id);
    expect([await back(id), await back(newSession().id), store.newestSeq(id)]).toEqual([[200, { changed: false }], [200, { changed: false }], events]);
  });

  test("says what is wrong with its code, and changes nothing then", async () => {
    const id = stoodIn();
    for (const body of ["{not json", "", "null", { to: "codex-acp" }]) {
      expect(await back(id, body)).toEqual([400, { error: "expected {}", code: "invalid_request" }]);
    }
    expect(await back("not-a-session")).toEqual([404, { error: "no session not-a-session", code: "not_found" }]);
    start = (signal) => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
    const turn = manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "Go on." }] }).catch(() => undefined);
    expect(await back(id)).toEqual([409, { error: expect.stringContaining("still works on an answer"), code: "turn_running" }]);
    await manager.close(id);
    await turn;
    expect(await back(id)).toEqual([409, { error: `session ${id} is closed`, code: "session_closed" }]);
    expect(store.get(id)?.backend).toBe("codex-acp");
    expect((await fetch(`${base}/v1/sessions/${id}/back`)).status).toBe(404);
  });
});
