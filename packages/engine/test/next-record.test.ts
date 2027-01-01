import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { Database, type SQLQueryBindings } from "bun:sqlite";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ContentBlock, PromptResponse } from "@agentclientprotocol/sdk";
import { type HandoverAi, type SessionRecord, sha256Hex } from "@aaroncx/protocol";
import { aiOf } from "../src/next-tables.ts";
import { type BackendHooks, BackendSetupError, type SessionBackend, SessionManager, type SessionManagerOptions } from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { STORY_BEGINS } from "../src/story.ts";
import { chunk, handover } from "./fixtures/log-events.ts";

/**
 * A session that went from one AI to another, as its next messages find it: which vendor they go to, with which conversation, and that
 * the record of what that one does not know goes with them until it was heard. The tests write the event and its rows themselves: who
 * moves a session, and when, is next-at-limit.test.ts's. What the record says is handovers.test.ts's and story.test.ts's.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

const CLAUDE = { backend: "claude-acp", model: "opus", name: "Claude" };
const CODEX = { backend: "codex-acp", name: "Codex" };
const LOOP = { backend: "native:ollama/qwen3:8b", name: "qwen3:8b" };
/** No limit is reached here, so nobody is asked who could go on. */
const NOBODY_NEXT = { allows: () => false, receiverOf: () => undefined, whyNotNow: async () => undefined };
const ofAi = ({ name: _name, ...runsOn }: HandoverAi) => runsOn;

function newDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-next-record-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(ready: () => boolean, what: string): Promise<void> {
  for (let tries = 0; tries < 2000; tries += 1) {
    if (ready()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

interface Turn {
  prompt: ContentBlock[];
  backend: string;
  end: (how?: PromptResponse["stopReason"] | Error) => void;
}

/** A monadd on a folder of monad's, with vendors that keep their conversations like the real ones and answer as the test says. */
function monad(home = newDir(), options: Partial<SessionManagerOptions> = {}) {
  const store = new SessionStore({ dbPath: join(home, "monad.db"), index: false });
  const starts: Array<{ record: SessionRecord; hooks: BackendHooks }> = [];
  const closed: string[] = [];
  const turns: Turn[] = [];
  const world = {
    /** The vendor does not have a conversation any more. */
    isLost: false,
    /** What keeps the message from it, once. Its program ends with that. */
    refuses: undefined as Error | undefined,
  };
  const manager = new SessionManager({
    store,
    env: { MONAD_HOME: home },
    idleEndMs: 0,
    createBackend: (record, hooks): SessionBackend => {
      starts.push({ record, hooks });
      if (!record.backend.startsWith("native:") && (record.agentSessionId === undefined || world.isLost)) {
        hooks.setAgentSessionId(`${record.backend} ${store.newestSeq(record.id)}`);
      }
      let stop: (() => void) | undefined;
      let isGone = false;
      return {
        get ended() {
          return isGone;
        },
        prompt: async ({ prompt }, beforeSend) => {
          const { refuses } = world;
          world.refuses = undefined;
          if (refuses) {
            isGone = true;
            throw refuses;
          }
          beforeSend();
          const { promise, resolve, reject } = Promise.withResolvers<PromptResponse>();
          stop = () => resolve({ stopReason: "cancelled" });
          turns.push({ prompt, backend: record.backend, end: (how = "end_turn") => (how instanceof Error ? reject(how) : resolve({ stopReason: how })) });
          return await promise;
        },
        cancel: async () => stop?.(),
        close: async () => {
          closed.push(record.backend);
        },
      };
    },
    ...options,
  });
  let isOpen = true;
  /** Ends this monadd, with whatever runs in it. */
  const end = async () => {
    if (isOpen) {
      isOpen = false;
      await manager.shutdown().catch(() => {});
      store.close();
    }
  };
  cleanups.push(end);

  /** What a takeover and a return write. */
  const passOn = (id: string, from: HandoverAi, to: HandoverAi) =>
    store.append(id, "error", handover("limit", from, to), () => store.next.passOn(id, { was: ofAi(from), to: ofAi(to) }));
  const goBack = (id: string, from: HandoverAi, to: HandoverAi) =>
    store.append(id, "error", handover("back", from, to), () => store.next.goBack(id, ofAi(from)));
  /** Sends a message, and gives its turn once the vendor has it. */
  const ask = async (id: string, text: string, files: Parameters<SessionManager["submit"]>[1]["attachments"] = undefined): Promise<Turn> => {
    const before = turns.length;
    manager.submit(id, { promptId: crypto.randomUUID(), text, ...(files ? { attachments: files } : {}) });
    await until(() => turns.length > before, "the turn");
    return turns.at(-1) as Turn;
  };
  const say = async (id: string, text: string, answer = "ok", how?: Parameters<Turn["end"]>[0]): Promise<Turn> => {
    const turn = await ask(id, text);
    starts.at(-1)?.hooks.onUpdate(chunk(id, answer, answer) as never);
    turn.end(how);
    await until(() => !manager.inTurn(id), "the end of the turn");
    return turn;
  };
  const behind = (id: string, { backend, model }: HandoverAi) => store.next.ofSession(id).find(({ ai }) => ai === aiOf(backend, model))?.behind;
  const session = async (runsOn: HandoverAi = CLAUDE, more: { cwd?: string } = {}) => (await manager.create({ cwd: "/tmp/repo", ...ofAi(runsOn), ...more })).id;
  return { home, store, manager, starts, closed, turns, world, end, passOn, goBack, ask, say, behind, session };
}

const textsOf = ({ prompt }: Turn) => prompt.map((block) => (block.type === "text" ? block.text : block.type));
/** What goes before the words of a message: who wrote or said what, by the record, or nothing. */
function heard(turn: Turn): string[] | undefined {
  const [record = "", ...rest] = textsOf(turn);
  if (!record.startsWith(STORY_BEGINS)) {
    expect(textsOf(turn).join("\n")).not.toContain(STORY_BEGINS);
    return undefined;
  }
  expect(rest.join("\n")).not.toContain(STORY_BEGINS);
  return record
    .split("\n")
    .slice(1, -2)
    .map((line) => JSON.parse(line) as Record<string, string>)
    .map(({ who, wrote, said }) => `${who}: ${wrote ?? said}`);
}
const headOf = (turn: Turn) => textsOf(turn)[0]?.split("\n")[0];
const tailOf = (turn: Turn) => textsOf(turn)[0]?.split("\n").at(-1);

/** A session in which Claude answered one message, and that is Codex's since then. */
async function passedOn(options: Partial<SessionManagerOptions> = {}) {
  const s = monad(newDir(), options);
  const id = await s.session();
  await s.say(id, "Why does it fail?", "The cache is old.");
  s.passOn(id, CLAUDE, CODEX);
  return { ...s, id };
}
const FIRST = ["person: Why does it fail?", "Claude: The cache is old."];

describe("a session that nobody took over", () => {
  test("sends its messages as they are, and looks once for each whether one has to bring something", async () => {
    const s = monad();
    const id = await s.session();
    await s.say(id, "one");
    const { query } = Database.prototype;
    let looks = 0;
    const counted = function <Row, Values extends SQLQueryBindings | SQLQueryBindings[]>(this: Database, sql: string) {
      looks += /session_ais|"handover"/.test(sql) ? 1 : 0;
      return query.call<Database, [string], ReturnType<typeof query<Row, Values>>>(this, sql);
    };
    const spy = spyOn(Database.prototype, "query").mockImplementation(counted);
    try {
      const turn = await s.ask(id, "two");
      for (let word = 0; word < 50; word += 1) {
        s.starts[0]?.hooks.onUpdate(chunk(id, `${word} `) as never);
      }
      turn.end();
      await until(() => !s.manager.inTurn(id), "the end of the turn");
    } finally {
      spy.mockRestore();
    }
    expect([looks, s.turns.map(({ prompt }) => prompt), s.starts.length, s.closed]).toEqual([1, [[{ type: "text", text: "one" }], [{ type: "text", text: "two" }]], 1, []]);
    expect(s.store.next.ofSession(id)).toEqual([]);
  });
});

describe("the next message after another AI got the session", () => {
  test("goes to that one in a conversation of its own, with the record once, which no log has", async () => {
    const { id, ...s } = await passedOn();
    const second = await s.say(id, "Then mend it.", "Mended.");
    expect([s.closed, s.starts.map(({ record: { backend, model, agentSessionId } }) => [backend, model, agentSessionId])]).toEqual([
      ["claude-acp"],
      [["claude-acp", "opus", undefined], ["codex-acp", undefined, undefined]],
    ]);
    expect([second.backend, heard(second), textsOf(second).slice(1)]).toEqual(["codex-acp", FIRST, ["Then mend it."]]);
    expect(headOf(second)).toStartWith(`${STORY_BEGINS}this chat was with Claude before, which reached its limit. You go on with it.`);
    expect(s.behind(id, CODEX)).toBeUndefined();
    const third = await s.say(id, "And now?");
    expect([third.backend, textsOf(third), s.starts.length]).toEqual(["codex-acp", ["And now?"], 2]);
    expect(JSON.stringify(s.store.replay(id))).not.toContain(STORY_BEGINS);
    expect(s.store.summaryOf(id)).toMatchObject({ lastLine: "ok", outcome: "ok" });
  });

  test("has it before the files and the words, which stay last", async () => {
    const { id, ...s } = await passedOn();
    const notes = Buffer.from("# Notes");
    s.manager.attachments.keep(notes);
    const turn = await s.ask(id, "Read this.", [{ sha256: sha256Hex(notes), name: "Notes.md" }]);
    expect([heard(turn), textsOf(turn).map((text) => text.slice(0, 20))]).toEqual([FIRST, [expect.stringContaining(STORY_BEGINS), "[The person attached", "Read this."]]);
    turn.end();
  });

  test("has it again after a stop, a failure and an answer that was cut off, with what was done until then", async () => {
    const { id, ...s } = await passedOn();
    const stopped = await s.ask(id, "first try");
    await s.manager.cancel(id);
    await until(() => !s.manager.inTurn(id), "the stop");
    const failed = await s.say(id, "second try", "half", new Error("it fell over"));
    const cut = await s.say(id, "third try", "much", "max_tokens");
    const good = await s.say(id, "fourth try", "done");
    const after = await s.say(id, "fifth");
    const [one, two, three] = [["person: first try"], ["person: second try", "Codex: half"], ["person: third try", "Codex: much"]];
    expect([stopped, failed, cut, good, after].map(heard)).toEqual([FIRST, [...FIRST, ...one], [...FIRST, ...one, ...two], [...FIRST, ...one, ...two, ...three], undefined]);
    const unfinished = "The last message in the record was not finished.";
    expect([stopped, failed, cut, good].map((turn) => tailOf(turn)?.includes(unfinished))).toEqual([false, true, true, true]);
  });

  test("has it also from the next monadd, and not once more from the one after that", async () => {
    const { id, ...first } = await passedOn();
    await first.end();
    const second = monad(first.home);
    await second.ask(id, "before the lights went out");
    await second.end();
    const third = monad(first.home);
    const turn = await third.say(id, "Go on.");
    expect([heard(second.turns[0] as Turn), heard(turn)]).toEqual([FIRST, [...FIRST, "person: before the lights went out"]]);
    await third.end();
    const fourth = monad(first.home);
    expect(heard(await fourth.say(id, "More."))).toBeUndefined();
    const conversations = [third, fourth].map(({ starts }) => starts[0]?.record.agentSessionId);
    expect(conversations).toEqual(Array(2).fill(expect.stringMatching(/^codex-acp \d+$/)));
  });

  test("that the vendor never got has it once it goes out", async () => {
    const { id, ...s } = await passedOn();
    s.world.refuses = new BackendSetupError("it ended", "Codex ended before it had the message");
    s.manager.submit(id, { promptId: "p1", text: "first" });
    await until(() => s.manager.queue(id).held && !s.manager.inTurn(id), "the message that waits");
    expect([s.turns.length, s.behind(id, CODEX)]).toEqual([1, 0]);
    const turn = await s.ask(id, "second");
    expect([heard(turn), textsOf(turn).slice(1)]).toEqual([FIRST, ["first"]]);
    turn.end();
  });

  test("goes to a new conversation where that AI ended before it had any message, and to the same one after that", async () => {
    const { id, ...s } = await passedOn();
    const endsBefore = async (text: string) => {
      s.world.refuses = new Error("it ended");
      s.manager.submit(id, { promptId: crypto.randomUUID(), text });
      await until(() => s.world.refuses === undefined && !s.manager.inTurn(id), "the failure");
    };
    await endsBefore("first");
    await endsBefore("second");
    await s.say(id, "third");
    const conversation = s.store.get(id)?.agentSessionId;
    await endsBefore("fourth");
    const turn = await s.say(id, "fifth");
    // Codex keeps nothing of a conversation without a message, and would say of it that it does not have it any more.
    expect(s.starts.slice(1).map(({ record }) => record.agentSessionId)).toEqual([undefined, undefined, undefined, conversation as string]);
    expect([conversation, heard(turn)]).toEqual([expect.stringMatching(/^codex-acp \d+$/), undefined]);
  });

  test("is without it where this monad cannot read who went on for whom, and no AI counts as told then", async () => {
    const s = monad();
    const id = await s.session();
    await s.say(id, "Why does it fail?");
    const line = handover("limit", CLAUDE, CODEX);
    s.store.append(id, "error", { ...line, handover: { ...line.handover, why: "asked" } }, () => s.store.next.passOn(id, { was: ofAi(CLAUDE), to: ofAi(CODEX) }));
    expect([heard(await s.say(id, "Then mend it.")), s.behind(id, CODEX)]).toEqual([undefined, 0]);
  });

  test("is without it where it is a command, and the one after that has it", async () => {
    const { id, ...s } = await passedOn();
    expect(textsOf(await s.say(id, "/status", "all well"))).toEqual(["/status"]);
    expect(textsOf(await s.say(id, " /mine it", "done"))).toEqual([" /mine it"]);
    expect(heard(await s.say(id, "/usr/local/bin is a path"))).toEqual([...FIRST, "person: /status", "Codex: all well", "person:  /mine it", "Codex: done"]);
    expect(heard(await s.say(id, "/status"))).toBeUndefined();
  });

  test("goes there as well where another monadd passed the session on, and no conversation is led twice", async () => {
    const s = monad();
    const id = await s.session();
    await s.say(id, "Why does it fail?", "The cache is old.");
    const other = monad(s.home);
    other.passOn(id, CLAUDE, CODEX);
    const turn = await s.say(id, "Go on.");
    expect([turn.backend, heard(turn), s.closed, other.starts]).toEqual(["codex-acp", FIRST, ["claude-acp"], []]);
  });

  test("tells a vendor that asks only of its own part of the chat", async () => {
    const { id, ...s } = await passedOn();
    await s.say(id, "And now?");
    const prompts = (at: number) => s.starts[at]?.hooks.replayTurns?.().filter(({ kind }) => kind === "prompt").length;
    // The message that was Claude's last one went on with Codex.
    expect([prompts(1), s.store.replayKinds(id, ["prompt"]).length]).toEqual([2, 2]);
    await s.say(id, "More.");
    s.goBack(id, CODEX, CLAUDE);
    await s.say(id, "Back.");
    expect([prompts(1), prompts(2)]).toEqual([3, 2]);
  });

  test("names no session after the record", async () => {
    const { id, ...s } = await passedOn();
    const turn = await s.ask(id, "Go on.");
    for (const title of [textsOf(turn)[0]?.slice(0, 200), "Mend the cache"]) {
      s.starts.at(-1)?.hooks.onUpdate({ sessionId: id, update: { sessionUpdate: "session_info_update", title } });
    }
    expect(s.store.replayKinds(id, ["update"]).flatMap(({ payload }) => (payload as { update: { title?: string } }).update.title ?? [])).toEqual(["Mend the cache"]);
    turn.end();
  });

  test("has no configured key in it", async () => {
    const { id, ...s } = await passedOn({ next: { ...NOBODY_NEXT, clean: (text) => text.replaceAll("cache", "[key]") } });
    expect(heard(await s.say(id, "The cache?"))).toEqual(["person: Why does it fail?", "Claude: The [key] is old."]);
  });
});

describe("the first AI, once it has the session again", () => {
  test("goes on in its own conversation and hears what was done meanwhile, once", async () => {
    const { id, ...s } = await passedOn();
    const conversation = s.store.next.ofSession(id)[0]?.agentSessionId;
    await s.say(id, "Then mend it.", "Mended.");
    s.goBack(id, CODEX, CLAUDE);
    const turn = await s.say(id, "Thanks. And the test?");
    expect([turn.backend, s.starts.at(-1)?.record.agentSessionId, s.starts.at(-1)?.record.model]).toEqual(["claude-acp", conversation as string, "opus"]);
    expect([heard(turn), headOf(turn)?.startsWith(`${STORY_BEGINS}you reached your limit in this chat. Then Codex went on with it`)]).toEqual([["person: Then mend it.", "Codex: Mended."], true]);
    expect(heard(await s.say(id, "More."))).toBeUndefined();

    // Codex again, in the conversation from before, and it hears only what is new.
    s.passOn(id, CLAUDE, CODEX);
    const again = await s.say(id, "Go on.");
    expect([again.backend, s.starts.at(-1)?.record.agentSessionId?.startsWith("codex-acp ")]).toEqual(["codex-acp", true]);
    expect(heard(again)).toEqual(["person: Thanks. And the test?", "Claude: ok", "person: More.", "Claude: ok"]);
    expect(headOf(again)).toContain("You have had this chat before, and the record begins where you left it.");
  });

  test("hears everything where its conversation is gone, also later", async () => {
    const { id, ...s } = await passedOn();
    await s.say(id, "Then mend it.", "Mended.");
    s.goBack(id, CODEX, CLAUDE);
    s.world.isLost = true;
    const turn = await s.say(id, "And the test?", "It passes.");
    expect([heard(turn), headOf(turn)?.includes("That conversation may not have the whole chat")]).toEqual([[...FIRST, "person: Then mend it.", "Codex: Mended."], true]);
    await s.end();
    const next = monad(s.home);
    next.world.isLost = true;
    expect(heard(await next.say(id, "More."))).toEqual([...FIRST, "person: Then mend it.", "Codex: Mended.", "person: And the test?", "Claude: It passes."]);
  });
});

test("another local model in Claude Code gets a program of its own, since each has the one model that it was started for", async () => {
  const s = monad();
  const local = (name: string) => ({ backend: `claude-local:ollama/${name}`, name });
  const id = await s.session();
  await s.say(id, "one");
  s.passOn(id, CLAUDE, local("a"));
  await s.say(id, "two");
  // Another monadd brings Claude back and passes the session on again, while the program of the first time still runs here.
  const other = monad(s.home);
  other.goBack(id, local("a"), CLAUDE);
  other.passOn(id, CLAUDE, local("b"));
  await s.say(id, "three");
  expect([s.turns.map(({ backend }) => backend), s.closed]).toEqual([["claude-acp", "claude-local:ollama/a", "claude-local:ollama/b"], ["claude-acp", "claude-local:ollama/a"]]);
});

describe("monad's own loop", () => {
  test("gets its messages as they are, and goes on in the same one with another provider's model", async () => {
    const s = monad(newDir(), { receiverOf: () => ({ mark: "m", ask: "It gets this chat." }) });
    const id = await s.session();
    await s.say(id, "one");
    s.passOn(id, CLAUDE, LOOP);
    s.store.agree(id, [["ollama", "m"], ["pc", "m"]]);
    const two = await s.say(id, "two");
    s.manager.setOptions(id, { backend: "native:pc/llama" });
    const three = await s.say(id, "three");
    expect([two, three].map(textsOf)).toEqual([["two"], ["three"]]);
    // It reads the log, so what it knows is not what a message brought.
    expect([s.behind(id, LOOP), s.starts.map(({ record }) => record.backend), s.closed]).toEqual([0, ["claude-acp", LOOP.backend], ["claude-acp"]]);
    const read = s.starts[1]?.hooks.replayLog().flatMap(({ kind, payload }) => (kind === "prompt" ? [(payload as { prompt: Array<{ text: string }> }).prompt[0]?.text] : []));
    expect(read).toEqual([expect.stringContaining('{"who":"Claude","said":"ok","now":true}'), "one", "two", "three"]);
  });
});
