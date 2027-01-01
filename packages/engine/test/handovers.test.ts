import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventKind, EventRecord } from "@aaroncx/protocol";
import { hasMessages, ownPart, promptsLetOut, type Reader, recordFor } from "../src/handovers.ts";
import { SessionStore } from "../src/store.ts";
import { STORY_BEGINS } from "../src/story.ts";
import { chunk, handover, prompt } from "./fixtures/log-events.ts";

/**
 * What a log in which AIs followed each other says of one of them: its own part, and what it has to hear. How that text is made is
 * story.test.ts's, and that a message brings it is next-record.test.ts's.
 */

const ID = "s";
const claude = { backend: "claude-acp", model: "opus", name: "Claude" };
const codex = { backend: "codex-acp", name: "Codex" };
const opencode = { backend: "opencode-acp", model: "openai/gpt-x", name: "GPT" };
const LIMIT = "You've hit your session limit";

type Step = [EventKind, unknown];
const log = (...steps: Step[]): EventRecord[] => steps.map(([kind, payload], at) => ({ seq: at + 1, sessionId: ID, ts: "2026-12-31T20:00:00.000Z", kind, payload }));
const wrote = (text: string): Step => ["prompt", prompt(ID, text)];
const said = (text: string): Step => ["update", chunk(ID, text, text)];
const ended = (stopReason = "end_turn", more: object = {}): Step => ["turn_ended", { stopReason, ...more }];
const failed = (more: object = { turn: { backend: "codex-acp" } }): Step => ["error", { message: "it failed", ...more }];
const moves = (...line: Parameters<typeof handover>): Step => ["error", handover(...line)];

const record = (events: EventRecord[], reader: Partial<Reader> = {}) =>
  recordFor(events, { backend: "codex-acp", prompt: events.length + 1, behind: 0, folder: "/work/app", home: "/Users/person", clean: (text) => text, ...reader });

/** What the record says, and what stands around it. */
function told(events: EventRecord[], reader: Partial<Reader> = {}) {
  const text = record(events, reader);
  if (!text) {
    return undefined;
  }
  const lines = text.split("\n");
  return { head: lines[0] as string, tail: lines.at(-1) as string, lines: lines.slice(1, -2).map((line) => JSON.parse(line) as Record<string, unknown>), text };
}

describe("an AI's own part of a log", () => {
  const events = log(
    wrote("one"), ended(), // 1, 2
    wrote("two"), moves("limit", claude, codex), ended(), // 3 to 5
    wrote("three"), moves("limit", codex, opencode), ended(), // 6 to 8
    moves("back", opencode, claude), wrote("four"), // 9, 10
    moves("limit", claude, { ...opencode, model: "openai/gpt-y" }), ended(), wrote("five"), // 11 to 13
  );
  const seqs = (ai: string) => ownPart(events, ai).map(({ seq }) => seq);

  test("is from each time that it got the session until it was left, with the message that was handed over", () => {
    expect(seqs("claude-acp")).toEqual([1, 2, 3, 9, 10]);
    expect(seqs("codex-acp")).toEqual([3, 4, 5, 6]);
    expect(seqs("opencode-acp:openai")).toEqual([6, 7, 8, 10, 11, 12, 13]);
    expect(seqs("opencode-acp:anthropic")).toEqual([]);
  });

  test("is the whole log where nobody followed another one, whoever asks", () => {
    const alone = log(wrote("one"), failed({ handover: { why: "later" } }), ended());
    expect([ownPart(alone, "claude-acp"), ownPart(alone, "x")]).toEqual([alone, alone]);
  });

  test("has every prompt but those that were never let out", () => {
    const some = log(wrote("one"), ended("cancelled", { notSent: 1 }), wrote("two"), failed({ notSent: 3 }), wrote("three"), ["closed", null]);
    expect(promptsLetOut(some).map(({ seq }) => seq)).toEqual([5]);
  });
});

describe("the vendor's conversation of an AI", () => {
  const on = (backend: string) => ({ turn: { backend } });
  const begun = [wrote("one"), moves("limit", claude, codex)];
  const has = (steps: Step[], ai = "codex-acp", waits?: number) => hasMessages(log(...steps), ai, waits);

  test("has the message with which it took over only once that turn ended on it, since it can have ended before it had that", () => {
    for (const end of [ended("end_turn", on("codex-acp")), ended("cancelled", on("codex-acp")), failed(on("codex-acp"))]) {
      expect([end, has([...begun, end])]).toEqual([end, true]);
    }
    for (const rest of [[], [ended("cancelled", on("claude-acp"))], [failed({}), failed(on("claude-acp"))], [moves("limit", codex, opencode), ended("end_turn", on("opencode-acp"))]]) {
      expect([rest, has([...begun, ...rest])]).toEqual([rest, false]);
    }
    expect(has(begun, "claude-acp")).toBe(true);
  });

  test("has every other one that went out to it, also where the end says nothing of whom it was", () => {
    const later = [...begun, failed(on("claude-acp")), wrote("two")]; // 1 to 4
    expect([has(later), has(later, "codex-acp", 4), has([...later, failed({ notSent: 4 })]), has([...later, ended()])]).toEqual([true, false, false, true]);
    const back = [wrote("one"), ended(), moves("limit", codex, claude), wrote("two"), ended(), moves("back", claude, codex), wrote("three")];
    expect([has(back, "codex-acp", 7), has(back, "claude-acp", 7), has(back, "opencode-acp:openai")]).toEqual([true, true, false]);
  });

  test("has what went out at all where nobody followed another one, whoever asks", () => {
    expect([has([wrote("one")], "x"), has([wrote("one")], "x", 1), has([wrote("one"), ended("cancelled", { notSent: 1 })]), has([])]).toEqual([true, false, false, false]);
  });
});

describe("the record for an AI", () => {
  const begun = [wrote("Why does it fail?"), said("The cache is old."), ended(), wrote("Mend it."), said("I begin."), said(LIMIT)];
  const passed = moves("limit", claude, codex, { said: LIMIT });

  test("that goes on with a message has what was done for that, and not the message itself", () => {
    const before = told(log(...begun, passed), { prompt: 4 });
    expect(before?.head).toStartWith(`${STORY_BEGINS}this chat was with Claude before, which reached its limit. You go on with it.`);
    // What the vendor said of its limit is in the event, so it is no word of Claude's.
    expect(before?.lines).toEqual([
      { who: "person", wrote: "Why does it fail?" },
      { who: "Claude", said: "The cache is old." },
      { who: "Claude", said: "I begin.", now: true },
    ]);
    expect(before?.tail).toContain("Claude had begun with the message below.");
  });

  test("names who had begun with the message, and not one that was to go on with it and never got it", () => {
    const missed = moves("limit", codex, opencode, { neverGotIt: true });
    const now = told(log(...begun, passed, missed), { prompt: 4, backend: "opencode-acp" });
    expect(now?.head).toStartWith(`${STORY_BEGINS}this chat was with Claude before, which reached its limit. You go on with it. Below is a record`);
    expect(now?.tail).toContain("Claude had begun with the message below.");
    expect(now?.lines.at(-1)).toEqual({ who: "Claude", said: "I begin.", now: true });
    const later = told(log(...begun, passed, missed, ended("cancelled")), { backend: "opencode-acp" });
    expect(later?.head).toContain("this chat was with Claude before, which reached its limit.");
    // That one was at no limit, and has nothing of this chat in its own conversation.
    const atLast = told(log(...begun, passed, missed, ended(), wrote("more"), moves("limit", opencode, codex)), { prompt: 10 });
    expect(atLast?.head).toStartWith(`${STORY_BEGINS}this chat was with opencode before, which reached its limit. You go on with it. Below is a record`);
  });

  test("that stands in since an earlier message ends before the new one, and says whether the last one is finished", () => {
    const tail = (...steps: Step[]) => told(log(...begun, passed, ...steps))?.tail;
    const after = told(log(...begun, passed, said("Done."), ended(), wrote("And now?"), said("not yet said")), { prompt: 10 });
    expect(after?.lines.slice(-3)).toEqual([{ who: "person", wrote: "Mend it." }, { who: "Claude", said: "I begin." }, { who: "Codex", said: "Done." }]);
    expect(after?.tail).toBe(`${STORY_BEGINS}The message below is a new one.]`);
    const unfinished = "The last message in the record was not finished.";
    for (const end of [ended("cancelled"), failed(), ended("max_tokens"), said("and then monad was gone")]) {
      expect([end, tail(end)?.includes(unfinished)]).toEqual([end, true]);
    }
    // One that was never let out changes nothing, and an error in an answer does not end it.
    expect(tail(failed({}), ended(), wrote("lost"), failed({ notSent: 10 }))).not.toContain(unfinished);
  });

  test("that is back says whether the message at which it was left was answered, by whomever", () => {
    const back = (...steps: Step[]) => told(log(...begun, passed, ...steps), { backend: "claude-acp", behind: 6 });
    const answered = back(said("Done."), ended(), moves("back", codex, claude));
    expect(answered?.head).toContain("Then Codex went on with it, and now you do again. Your own conversation may still show the last message before that as unanswered. It was answered.");
    // It has all before in its own conversation.
    expect(answered?.lines).toEqual([{ who: "Codex", said: "Done." }]);
    const byTheThird = back(said("I try."), moves("limit", codex, opencode), said("Done."), ended(), wrote("more"), failed(), moves("back", opencode, claude));
    expect(byTheThird?.head).toContain("Then opencode went on with it");
    expect(byTheThird?.head).toContain("It was answered.");
    expect(byTheThird?.lines.map(({ who }) => who)).toEqual(["Codex", "GPT", "person"]);
    expect(byTheThird?.tail).toContain("was not finished");
    for (const end of [ended("cancelled"), failed()]) {
      expect(back(said("Done."), end, moves("back", codex, claude))?.head).toContain("It was not finished.");
    }
    // A second time the first one says nothing of it.
    const again = back(said("Done."), ended(), moves("back", codex, claude), wrote("more"), moves("limit", claude, codex), said("so"), failed(), moves("back", codex, claude));
    expect(again?.head).toContain("It was not finished.");
  });

  test("says of a message at its own limit what became of it, also to one that stands in again", () => {
    // Codex stood in, reached its limit too, and now gets the chat a second time.
    const again = (...end: Step[]) =>
      log(...begun, passed, ended(), wrote("more"), moves("limit", codex, opencode), ...end, moves("back", opencode, claude), wrote("last"), said("so"), passed);
    for (const [end, words] of [[ended(), "It was answered."], [failed(), "It was not finished."]] as const) {
      const events = again(end);
      expect([words, told(events, { prompt: events.length - 2 })?.head.includes(words)]).toEqual([words, true]);
      // And with the next message, where nobody had begun with that.
      expect([words, told([...events, ...log(ended())].map((event, at) => ({ ...event, seq: at + 1 })))?.head.includes(words)]).toEqual([words, true]);
    }
    expect(told(log(...begun, passed), { prompt: 4 })?.head).not.toContain("unanswered");
  });

  test("that goes on with a message hears that the one before it was not finished", () => {
    const tail = (end: Step) => told(log(wrote("Why?"), said("I look."), end, wrote("Go on."), passed), { prompt: 4 })?.tail;
    expect(tail(ended())).not.toContain("was not finished");
    for (const end of [ended("cancelled"), failed()]) {
      expect(tail(end)).toContain("The message before it was not finished.");
    }
  });

  test("is empty where nothing was said since, and not there where the log does not say who went on for whom", () => {
    expect(record(log(...begun, passed, moves("back", codex, claude)), { backend: "claude-acp", behind: 6 })).toBe("");
    const later = { ...handover("limit", claude, codex).handover, why: "asked" }; // Of a monad that came after this one.
    expect([record(log(...begun)), record(log(...begun, failed({ handover: later }), ended()))]).toEqual([undefined, undefined]);
  });

  test("has the room that its model has, no name of a folder, and no configured key", () => {
    const many = log(...Array.from({ length: 400 }, (_, at): Step[] => [wrote(`${at} ${"word ".repeat(80)}`), ended()]).flat(), wrote("In /work/app/src the key is hunter-key-1."), ended(), passed);
    const length = (backend: string) => told(many, { backend })?.text.length as number;
    for (const [backend, room] of [["claude-local:ollama/qwen3:8b", 24_000], ["codex-acp", 60_000], ["claude-acp", 60_000], ["opencode-acp", 60_000]] as const) {
      expect([backend, length(backend) <= room, length(backend) > room * 0.9]).toEqual([backend, true, true]);
    }
    expect(told(many, { clean: (text) => text.replaceAll("hunter-key-1", "[key]") })?.text).toContain("the key is [key].");
  });
});

describe("what the store reads of such a log", () => {
  const stores: SessionStore[] = [];
  const dirs: string[] = [];
  afterEach(() => {
    stores.splice(0).forEach((store) => store.close());
    dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  });

  test("the vendor's mode is of the AI that has the session, since it has it", () => {
    const dir = mkdtempSync(join(tmpdir(), "monad-handovers-"));
    dirs.push(dir);
    const store = new SessionStore({ dbPath: join(dir, "monad.db") });
    stores.push(store);
    const now = new Date().toISOString();
    const { id } = store.create({ id: Bun.randomUUIDv7(), cwd: "/tmp/repo", backend: "claude-acp", mode: "interactive", status: "idle", trust: "trusted", createdAt: now, updatedAt: now });
    const mode = (currentModeId: string) => store.append(id, "update", { sessionId: id, update: { sessionUpdate: "current_mode_update", currentModeId } });
    const [was, to] = [{ backend: "claude-acp" }, { backend: "codex-acp" }];
    mode("plan");
    expect(store.lastVendorMode(id)).toBe("plan");
    store.append(id, "error", handover("limit", claude, codex), () => store.next.passOn(id, { was, to }));
    expect(store.lastVendorMode(id)).toBeUndefined();
    mode("auto");
    expect(store.lastVendorMode(id)).toBe("auto");
    store.append(id, "error", handover("back", codex, claude), () => store.next.goBack(id, to));
    expect(store.lastVendorMode(id)).toBeUndefined();
  });
});
