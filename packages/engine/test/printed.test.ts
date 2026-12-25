import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionRecord } from "@aaroncx/protocol";
import { pieceOf, PRINTED_META_KEY, printedPiece } from "../src/printed.ts";
import { SessionStore } from "../src/store.ts";

/** What a command prints for longer is in the log once, in pieces, and whoever reads the end of the command gets all of it there. */

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).reverse().forEach((cleanup) => cleanup()));

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "monad-printed-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new SessionStore({ dbPath: join(dir, "monad.db") });
  cleanups.push(() => store.close());
  const [id, other] = [Bun.randomUUIDv7(), Bun.randomUUIDv7()];
  const now = new Date().toISOString();
  for (const each of [id, other]) {
    store.create({ id: each, cwd: dir, backend: "codex-acp", mode: "interactive", status: "idle", trust: "trusted", createdAt: now, updatedAt: now });
  }
  const end = (toolCallId: string, printed: unknown, more: object = {}) => ({
    sessionId: "s",
    update: { sessionUpdate: "tool_call_update", toolCallId, status: "completed", ...more, _meta: { terminal_exit: { exit_code: 0 }, [PRINTED_META_KEY]: printed } },
  });
  return { store, id, other, end };
}
const text = (text: string) => ({ type: "content", content: { type: "text", text } });

test("the end has the pieces of its own command and session, with what was before them and after them, for everybody who reads it", () => {
  const { store, id, other, end } = setup();
  store.append(id, "update", printedPiece("s", "one", "an older one of that name\n"));
  store.append(other, "update", printedPiece("s", "one", "another session\n"));
  const first = store.append(id, "update", printedPiece("s", "one", "1\n"));
  store.append(id, "update", printedPiece("s", "two", "another command\n"));
  store.append(id, "update", printedPiece("s", "one", '2 "two" "monad.sh/printed"\n'));
  store.append(id, "update", printedPiece("s", "one", "\n[note]", true));
  const said = store.append(id, "update", end("one", { pieces: 2, before: "0\n", after: "3\n" }, { content: [text("its own")] }));
  const whole = {
    sessionId: "s",
    update: { sessionUpdate: "tool_call_update", toolCallId: "one", status: "completed", content: [text("its own"), text('0\n1\n2 "two" "monad.sh/printed"\n3\n')], _meta: { terminal_exit: { exit_code: 0 } } },
  };
  expect(said.payload).toEqual(whole);
  expect(store.replay(id).at(-1)?.payload).toEqual(whole);
  expect(store.replayKinds(id, ["update"]).at(-1)?.payload).toEqual(whole);
  expect(store.eventsBefore(id, Number.MAX_SAFE_INTEGER, 1)[0]?.payload).toEqual(whole);
  expect(store.eventsAfter(id, said.seq - 1, said.seq, 1)[0]?.payload).toEqual(whole);
  // The pieces are as they were written.
  expect(store.eventsAfter(id, first.seq - 1, first.seq, 1)[0]?.payload).toEqual({
    sessionId: "s",
    update: { sessionUpdate: "tool_call_update", toolCallId: "one", _meta: { terminal_output_delta: { data: "1\n", terminal_id: "one" } } },
  });
});

test("an update is a piece or something else", () => {
  const { store, id, end } = setup();
  const kinds = [
    printedPiece("s", "one", "1"),
    end("one", { pieces: 1, after: "" }),
    { sessionId: "s", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "hi" } } },
    { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "one", status: "failed", _meta: { terminal_output_delta: { data: "1", terminal_id: "one" } } } },
    null,
  ];
  expect(kinds.map((payload) => pieceOf(store.append(id, "update", payload)))).toEqual(["1", undefined, undefined, undefined, undefined]);
  expect(pieceOf(store.append(id, "error", { message: "no" }))).toBeUndefined();
});

test("that a command still runs is no activity of its session, and the update that ends it is", () => {
  const { store, id, end } = setup();
  const [long, later] = ["2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z"];
  const made = (updatedAt: string) => store.create({ ...(store.get(id) as SessionRecord), id: Bun.randomUUIDv7(), updatedAt }).id;
  const [still, last] = [made(long), made(later)];
  const order = () => store.listSessions({ archived: false, limit: 9 }).map((each) => each.id).filter((each) => each === still || each === last);
  // As Claude Code's adapter says it of any call, every 30 seconds.
  const ran = (seconds: number, more: object = {}) => ({
    sessionId: "s",
    update: { toolCallId: "one", ...more, _meta: { claudeCode: { toolName: "Bash", toolResponse: { elapsedTimeSeconds: seconds } } }, sessionUpdate: "tool_call_update" },
  });
  for (const runs of [printedPiece("s", "one", "1\n"), printedPiece("s", "one", "1\n", true), ran(60)]) {
    const { seq } = store.append(still, "update", runs);
    // It is in the log all the same, and a list that somebody reads page by page has the session where it was.
    expect(store.listing(still)).toMatchObject({ updatedAt: long, summary: { seq } });
    expect(order()).toEqual([last, still]);
    expect(store.listSessions({ archived: false, limit: 9, after: { updatedAt: later, id: last } }).map((each) => each.id)).toEqual([still]);
  }
  store.append(still, "update", end("one", { pieces: 1, after: "" }));
  expect(store.listing(still)?.updatedAt).not.toBe(long);
  expect(order()).toEqual([still, last]);
  // The first time that the adapter says it, it also says that the call runs now.
  const begins = made(long);
  store.append(begins, "update", ran(30, { status: "in_progress" }));
  expect(store.listing(begins)?.updatedAt).not.toBe(long);
});

test("what no monad wrote stays as it is", () => {
  const { store, id, end } = setup();
  for (const strange of [null, "note", {}, { pieces: -1 }, { pieces: "1" }, { pieces: 1.5, after: "x" }]) {
    const payload = end("one", strange);
    expect(store.append(id, "update", payload).payload).toEqual(payload);
  }
});
