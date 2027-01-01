import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EventKind, EventRecord } from "@aaroncx/protocol";
import { didMeanwhile, hasMessages, logForLoop, ownPart, promptsLetOut, type Reader, recordFor, withHandover } from "../src/handovers.ts";
import { SessionStore } from "../src/store.ts";
import { STORY_BEGINS } from "../src/story.ts";
import { chunk, handover, prompt, toolCall, toolUpdate, usage } from "./fixtures/log-events.ts";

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

describe("a stand-in for which somebody chooses another model", () => {
  const on = (model: string, provider = "ollama") => ({ backend: `native:${provider}/${model}`, name: model });
  const [qwen, llama] = [on("qwen3:8b"), on("llama3:8b")];
  const chose = ({ backend }: { backend: string }, model?: string): Step => ["options_changed", { backend, ...(model ? { model } : {}), by: "human" }];
  const by = ({ backend, name }: { backend: string; name: string }) => ended("end_turn", { turn: { backend, model: name } });
  const begun = [wrote("Mend it."), said("I begin."), said(LIMIT), moves("limit", claude, qwen, { said: LIMIT })];
  /** Who wrote or said what, as Claude hears it at its return, and who the chat says that it hears of. */
  const heard = (...steps: Step[]) => {
    const events = log(...begun, ...steps);
    const lines = told([...events, ...log(moves("back", llama, claude))].map((event, at) => ({ ...event, seq: at + 1 })), { backend: "claude-acp", behind: 3 })?.lines;
    return [lines?.map(({ who, wrote: words, said: answer }) => `${who}: ${words ?? answer}`), didMeanwhile(events)];
  };

  test("is that one from the next message on: each has its own words, and the chat names both", () => {
    expect(heard(said("I go on."), by(qwen), chose(llama), wrote("And now?"), said("Done."), by(llama))).toEqual([
      ["qwen3:8b: I go on.", "person: And now?", "llama3:8b: Done."],
      ["qwen3:8b", "llama3:8b"],
    ]);
    // And so is one of another provider, one that nobody said the end of, and the first one where that is chosen once more.
    expect(heard(said("a"), by(qwen), chose(on("gpt-x", "pc")), wrote("b"), said("c"), wrote("d"), said("e"), chose(qwen), wrote("f"), said("g"))).toEqual([
      ["qwen3:8b: a", "person: b", "gpt-x: c", "person: d", "gpt-x: e", "person: f", "qwen3:8b: g"],
      ["qwen3:8b", "gpt-x"],
    ]);
  });

  test("goes on with the answer that runs, but where its provider was left before it had said anything", () => {
    expect(heard(said("I go"), chose(llama), said("on."), by(qwen))).toEqual([["qwen3:8b: I go", "qwen3:8b: on."], ["qwen3:8b"]]);
    const pc = on("gpt-x", "pc");
    expect(heard(said("Done."), by(qwen), wrote("And now?"), chose(pc), said("So."), by(pc))).toEqual([["qwen3:8b: Done.", "person: And now?", "gpt-x: So."], ["qwen3:8b", "gpt-x"]]);
    expect(heard(chose(pc), said("So."), by(pc))).toEqual([["gpt-x: So."], ["gpt-x"]]);
  });

  test("keeps the name that it has on the person's list where its harness and its provider stay", () => {
    const gpt = { ...opencode, name: "opencode (openai)" };
    const steps = (...models: string[]) => models.flatMap((model): Step[] => [chose(gpt, model), wrote(model), said("so"), ended("end_turn", { turn: { backend: gpt.backend, model } })]);
    const begins = [wrote("one"), moves("limit", claude, gpt), said("a"), ended()];
    expect(didMeanwhile(log(...begins, ...steps("openai/gpt-y")))).toEqual(["opencode (openai)"]);
    expect(didMeanwhile(log(...begins, ...steps("anthropic/x", "openai/gpt-x")))).toEqual(["opencode (openai)", "opencode"]);
    expect(didMeanwhile(log(wrote("one"), moves("limit", claude, codex), chose(codex, "gpt-z"), said("a"), ended("end_turn", { turn: { backend: codex.backend, model: "gpt-z" } })))).toEqual(["Codex"]);
  });
});

describe("the log for monad's own loop", () => {
  const loop = { backend: "native:ollama/qwen3:8b", name: "Qwen" };
  const reader = { backend: loop.backend, folder: "/work/app", home: "/Users/person", clean: (text: string) => text };
  const read = (events: EventRecord[]) => logForLoop(events, reader);
  /** What its messages are made of: the words of each prompt, and the kind of each update. */
  const shown = (events: EventRecord[]) =>
    events.map(({ kind, payload }) =>
      kind === "prompt" ? (payload as ReturnType<typeof prompt>).prompt.map(({ text }) => text).join() : (payload as { update: { sessionUpdate: string } }).update.sessionUpdate,
    );
  const begun = [
    wrote("Why does it fail?"), said("The cache is old."), ["update", usage(ID, 150_000, 200_000)], ended(), // 1 to 4
    wrote("lost"), failed({ notSent: 5 }), // 5, 6
    wrote("Mend it."), ["update", toolCall(ID, "x")], ["update", toolUpdate(ID, "x")], ["update", usage(ID, 160_000, 200_000)], said(LIMIT), // 7 to 11
  ] satisfies Step[];
  const passed = moves("limit", claude, loop, { said: LIMIT });
  const since = [said("I go on."), ["update", usage(ID, 9_000, 29_491)], ended(), wrote("taken back"), ended("cancelled", { notSent: 16 }), wrote("And now?")] satisfies Step[]; // 13 to 18

  test("is the prompts that went out and all updates where nobody passed the chat on", () => {
    const alone = log(...begun);
    expect(read(alone)).toEqual([0, 1, 2, 6, 7, 8, 9, 10].map((at) => alone[at] as EventRecord));
    expect(read([])).toEqual([]);
  });

  test("has nothing of another AI's but the record, before the message with which the chat came", () => {
    const events = log(...begun, passed, ...since);
    const [made, ...rest] = read(events);
    expect(rest).toEqual([6, 12, 13, 17].map((at) => events[at] as EventRecord));
    // The record as every other AI gets it, with what was done for this message, and without the message.
    expect([made?.kind, shown([made as EventRecord])]).toEqual(["prompt", [recordFor(events.slice(0, 12), { ...reader, prompt: 7, behind: 0 }) as string]]);
    const text = shown([made as EventRecord])[0] as string;
    expect(text.split("\n").slice(1, -2).map((line) => JSON.parse(line))).toEqual([
      { who: "person", wrote: "Why does it fail?" },
      { who: "Claude", said: "The cache is old." },
      { who: "Claude", did: "Read README.md", gave: "done", end: "completed", now: true },
    ]);
    expect([text.startsWith(`${STORY_BEGINS}this chat was with Claude before`), text.split("\n").at(-1)?.includes("Claude had begun with the message below.")]).toEqual([true, true]);
  });

  test("begins with the same words whatever comes later, and already before the change is written", () => {
    const first = shown(read(withHandover(log(...begun), ID, (passed[1] as { handover: Parameters<typeof withHandover>[2] }).handover)));
    expect(first).toEqual([expect.stringMatching(/^\[monad: /), "Mend it."]);
    for (let length = 0; length <= since.length; length += 1) {
      expect(shown(read(log(...begun, passed, ...since.slice(0, length)))).slice(0, 2)).toEqual(first);
    }
  });

  test("is the message alone where nothing was before it", () => {
    expect(shown(read(log(wrote("Mend it."), said(LIMIT), passed, said("I go on."))))).toEqual(["Mend it.", "agent_message_chunk"]);
  });

  test("goes on with the message that the change names, and has one of another monadd behind it in the record", () => {
    const events = log(...begun, wrote("And this?"), moves("limit", claude, loop, { said: LIMIT, prompt: 7 }), said("I go on."));
    const got = shown(read(events));
    expect([got.slice(1), got[0]?.includes('{"who":"person","wrote":"And this?","now":true}'), got[0]?.includes("Mend it.")]).toEqual([["Mend it.", "agent_message_chunk"], true, false]);
  });

  test("goes on with its own turn's message where the chat came to it behind that, and by the change at every later one", () => {
    const events = log(...begun, wrote("And this?"), moves("limit", claude, loop, { said: LIMIT, prompt: 7 }), said("I go on."), wrote("And now?")); // 12 to 15
    const of = (prompt: number) => shown(logForLoop(events.slice(0, prompt === 15 ? 15 : 14), { ...reader, prompt }));
    const own = of(12);
    expect([own.slice(1), own[0]?.includes('{"who":"person","wrote":"Mend it."}'), own[0]?.includes("And this?")]).toEqual([["And this?", "agent_message_chunk"], true, false]);
    expect(of(15)).toEqual([...of(7), "And now?"]);
    expect(of(7)).toEqual(shown(read(events.slice(0, 14))));
  });

  test("has one record where the loop goes on a second time, and its own calls from before are only in that", () => {
    const again = [...begun, passed, ["update", toolCall(ID, "own")], ["update", toolUpdate(ID, "own")], ...since.slice(0, 3), moves("back", loop, claude), wrote("Once more."), said("I look."), passed, said("So.")] satisfies Step[];
    const got = shown(read(log(...again)));
    expect(got).toEqual([expect.stringMatching(/^\[monad: /), "Once more.", "agent_message_chunk"]);
    const lines = (got[0] as string).split("\n").slice(1, -2).map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map(({ who, wrote: words, said: answer, did }) => `${who}: ${words ?? answer ?? did}`)).toEqual([
      "person: Why does it fail?", "Claude: The cache is old.", "person: Mend it.", "Claude: Read README.md", "Qwen: Read README.md", "Qwen: I go on.", "Claude: I look.",
    ]);
  });

  test("tells of whoever began with the message where somebody else was to go on first and never got it", () => {
    const got = shown(read(log(...begun, moves("limit", claude, codex, { said: LIMIT }), moves("limit", codex, loop, { neverGotIt: true }))));
    expect([got.length, got[0]?.includes("this chat was with Claude before"), got[1]]).toEqual([2, true, "Mend it."]);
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
