import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContentBlock, type PromptResponse, RequestError } from "@agentclientprotocol/sdk";
import { plannedCommands } from "@aaroncx/checks";
import { CUT_OFF_META_KEY, type ErrorPayload, ErrorPayloadSchema, type EventRecord, type SessionRecord, sha256Hex, type TurnEndedPayload } from "@aaroncx/protocol";
import { checksBinding } from "../src/checks-binding.ts";
import { aiOf, type NextAi, writeNextAis } from "../src/next-tables.ts";
import {
  type BackendHooks,
  BackendSetupError,
  COMPANY_MARK,
  LimitReachedError,
  type NextAis,
  NoRoomError,
  type SessionBackend,
  SessionManager,
  type SessionManagerOptions,
  SessionOptionError,
  SessionWriteError,
  type SubmittedPrompt,
} from "../src/session.ts";
import { SessionStore } from "../src/store.ts";
import { STORY_BEGINS } from "../src/story.ts";
import { atItsLimit, momentOf, onlyRegistered } from "../src/takeover.ts";
import { mcpToolRequest } from "./fixtures/claude-agent-acp-0.117.1.ts";
import { jpeg } from "./fixtures/jpeg.ts";
import { chunk, permissionRequested, toolCall, toolUpdate } from "./fixtures/log-events.ts";

/**
 * A chat whose AI reaches its limit, and the next one of the person's list that goes on with the message: who gets what, what the log says
 * of it, and what becomes of the chat where something else comes in between. What the record for the next one says is story.test.ts's, and
 * which conversation a later message goes to is next-record.test.ts's. The vendors are scripted here; packages/backends/test/next-at-limit.test.ts
 * has the real programs.
 */

const cleanups: Array<() => unknown> = [];
/** What monadd's own log says. */
let logged: string[] = [];
beforeEach(() => {
  logged = [];
  const log = spyOn(console, "error").mockImplementation((line) => void logged.push(String(line)));
  cleanups.push(() => log.mockRestore());
});
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

const entry = (backend: string, name: string, more: Partial<NextAi> = {}): NextAi => ({
  ai: aiOf(backend, more.model),
  backend,
  name,
  ask: `${name} gets this chat.`,
  mark: COMPANY_MARK,
  agreedAt: "2026-12-31T10:00:00.000Z",
  ...more,
});
const CLAUDE = entry("claude-acp", "Claude");
const CODEX = entry("codex-acp", "Codex");
const OPENCODE = entry("opencode-acp", "opencode", { model: "openai/gpt-5.5" });
const LOCAL = entry("claude-local:ollama/qwen3:8b", "qwen3:8b", { mark: "this computer" });
const LOOP = entry("native:ollama/qwen3:8b", "qwen3:8b in monad", { mark: "this computer" });

const HOUR_MS = 60 * 60_000;
const UNTIL = new Date(Date.now() + 30 * HOUR_MS).toISOString();
const SAID = "You've hit your session limit";
const atLimit = (until: string | undefined = UNTIL, said = SAID) => new LimitReachedError(-32003, said, { errorKind: "rate_limit", poolId: "plan" }, until);
const CLAUDE_AT_LIMIT = `Claude ${atItsLimit(UNTIL)}.`;
const CODEX_GOES_ON = `line: ${CLAUDE_AT_LIMIT} Codex goes on here with your message.`;
const NOT_FINISHED = "Your message is not finished. Send it again when one of them works.";

function newDir(): string {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "monad-next-at-limit-")));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function until(ready: () => unknown, what: string): Promise<void> {
  for (let tries = 0; tries < 1500; tries += 1) {
    if (ready()) {
      return;
    }
    await Bun.sleep(2);
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** Something that waits until the test lets it go on, and says that it was reached. */
function gate() {
  const [at, open] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const wait = async () => {
    at.resolve();
    await open.promise;
  };
  cleanups.push(() => open.resolve());
  return { wait, reached: at.promise, go: () => open.resolve() };
}

interface Turn {
  prompt: ContentBlock[];
  record: SessionRecord;
  hooks: BackendHooks;
  says: (text: string) => void;
  end: (how?: PromptResponse["stopReason"] | Error) => void;
}

/** What a test makes of the AIs of one kind. Each runs at every start, message and end until the test takes it away. */
interface Vendor {
  /** Before the factory hands it back. */
  starting?: (hooks: BackendHooks, signal: AbortSignal) => unknown;
  /** Before it lets the message out. */
  sending?: (hooks: BackendHooks) => unknown;
  /** Before it says that it did not, because monad kept it back. */
  keptBack?: () => unknown;
  /** In place of that: how monad's own loop ends a turn in which its model never got the message. */
  instead?: (beforeSend: (outdated?: boolean, nobodyHasIt?: boolean) => void) => PromptResponse | undefined | Promise<undefined>;
  /** Right after it did, in the same step. */
  sent?: () => void;
  closing?: () => unknown;
  /** Before it takes another mode. */
  switching?: () => unknown;
  tokens?: number;
}

function monad({ home = newDir(), list, without = false, ...options }: { home?: string; list?: NextAi[]; without?: boolean } & Partial<SessionManagerOptions> = {}) {
  const store = new SessionStore({ dbPath: join(home, "monad.db"), index: false });
  if (list) {
    store.next.set(list);
  }
  const starts: Array<{ record: SessionRecord; hooks: BackendHooks }> = [];
  const closed: string[] = [];
  const turns: Turn[] = [];
  const vendors: Record<string, Vendor> = {};
  const world = {
    allowed: true,
    marks: {} as Record<string, string | undefined>,
    /** Who cannot go on now, and why. */
    not: {} as Record<string, string>,
    looking: undefined as ((ai: string) => unknown) | undefined,
    looks: [] as Array<[string, boolean]>,
  };
  const next: NextAis = {
    allows: () => world.allowed,
    receiverOf: ({ ai, mark, ask }) => {
      const now = ai in world.marks ? world.marks[ai] : mark;
      return now === undefined ? undefined : { mark: now, ask };
    },
    whyNotNow: async ({ ai }, { hasPicture }) => {
      world.looks.push([ai, hasPicture]);
      await world.looking?.(ai);
      return world.not[ai];
    },
    clean: (text) => text,
  };
  const manager = new SessionManager({
    store,
    env: { MONAD_HOME: home },
    idleEndMs: 0,
    shutdownStartWaitMs: 50,
    receiverOf: (backend) => (backend.startsWith("claude-local:") ? { mark: "this computer", ask: "Ollama on this computer gets it." } : undefined),
    ...(without ? {} : { next }),
    createBackend: async (record, hooks, signal): Promise<SessionBackend> => {
      const kind = record.backend.split(":")[0] as string;
      const vendor = () => vendors[kind] ?? {};
      starts.push({ record, hooks });
      if (record.agentSessionId === undefined) {
        hooks.setAgentSessionId(`${kind} ${starts.length}`);
      }
      await vendor().starting?.(hooks, signal);
      let running: ReturnType<typeof Promise.withResolvers<PromptResponse>> | undefined;
      let isGone = false;
      return {
        get ended() {
          return isGone;
        },
        setSessionMode: async () => {
          await vendor().switching?.();
          return undefined;
        },
        prompt: async ({ prompt }, beforeSend) => {
          await vendor().sending?.(hooks);
          try {
            const unsent = await vendor().instead?.(beforeSend);
            if (unsent) {
              return unsent;
            }
            beforeSend();
          } catch (error) {
            await vendor().keptBack?.();
            throw error;
          }
          const turn = Promise.withResolvers<PromptResponse>();
          running = turn;
          turns.push({
            prompt,
            record,
            hooks,
            says: (text) => hooks.onUpdate(chunk(record.id, text, crypto.randomUUID()) as never),
            end: (how = "end_turn") => {
              const { tokens } = vendor();
              const usage = tokens === undefined ? {} : { usage: { inputTokens: tokens, outputTokens: 1 } };
              how instanceof Error ? turn.reject(how) : turn.resolve({ stopReason: how, ...usage } as PromptResponse);
            },
          });
          vendor().sent?.();
          return await turn.promise;
        },
        cancel: async () => running?.resolve({ stopReason: "cancelled" }),
        close: async () => {
          running?.reject(new Error("ACP connection closed"));
          await vendor().closing?.();
          isGone = true;
          closed.push(kind);
        },
      };
    },
    ...options,
  });
  manager.judgePermissions(() => ({ registered: true, allowed: true, canDecide: true }));
  let isOpen = true;
  const end = async () => {
    if (isOpen) {
      isOpen = false;
      await manager.shutdown().catch(() => {});
      store.close();
    }
  };
  /** This monadd is gone in the middle of what it does. */
  const die = () => {
    isOpen = false;
    store.close();
  };
  cleanups.push(end);

  const send = (id: string, text: string, more: Partial<SubmittedPrompt> = {}) => manager.submit(id, { promptId: crypto.randomUUID(), text, deviceId: "phone", ...more });
  const nextTurn = async (act: () => unknown): Promise<Turn> => {
    const before = turns.length;
    act();
    await until(() => turns.length > before, "the turn");
    return turns.at(-1) as Turn;
  };
  const ask = (id: string, text: string, more?: Partial<SubmittedPrompt>) => nextTurn(() => send(id, text, more));
  const isOver = (id: string) => until(() => !manager.inTurn(id), "the end of the turn");
  const say = async (id: string, text: string, answer = "ok"): Promise<Turn> => {
    const turn = await ask(id, text);
    turn.says(answer);
    turn.end();
    await isOver(id);
    return turn;
  };
  const session = async (runsOn: Pick<NextAi, "backend" | "model" | "effort"> = CLAUDE, more: Partial<Parameters<SessionManager["create"]>[0]> = {}) => {
    const { backend, model, effort } = runsOn;
    const cwd = join(home, "repo"); // There, and written as Windows has it: a folder that is neither is not trusted there.
    mkdirSync(cwd, { recursive: true });
    return (await manager.create({ cwd, backend, ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...more })).id;
  };
  const log = (id: string) => store.replay(id).flatMap(lineOf);
  const has = (id: string) => store.get(id)?.backend;
  const row = (id: string, ai: NextAi) => store.next.ofSession(id).find((each) => each.ai === ai.ai);
  return { home, store, manager, starts, closed, turns, vendors, world, end, die, send, nextTurn, ask, isOver, say, session, log, has, row };
}
type Monad = ReturnType<typeof monad>;

/** An event in a line, without what every session has at its start. */
function lineOf({ kind, payload }: EventRecord): string[] {
  switch (kind) {
    case "session_created":
      return [];
    case "prompt":
      return [`person: ${(payload as { prompt: ContentBlock[] }).prompt.map((block) => (block.type === "text" ? block.text : block.type)).join(" ")}`];
    case "update": {
      const { update } = payload as { update: Record<string, never> };
      const { sessionUpdate, content, title, toolCallId, status, _meta } = update as Record<string, unknown>;
      return [
        sessionUpdate === "agent_message_chunk"
          ? `says: ${(content as { text: string }).text}`
          : sessionUpdate === "tool_call"
            ? `call ${toolCallId}: ${title}`
            : `${sessionUpdate === "tool_call_update" ? `call ${toolCallId}` : sessionUpdate}: ${status}${(_meta as Record<string, unknown>)?.[CUT_OFF_META_KEY] === true ? ", cut off" : ""}`,
      ];
    }
    case "permissions_changed":
      return [`asks: ${(payload as { to: string; reason: string }).to === "ask"}, ${(payload as { reason: string }).reason}`];
    case "turn_ended":
    case "error": {
      const { stopReason, message, turn, notSent, notice, handover } = payload as ErrorPayload & TurnEndedPayload;
      const of = turn ? ` of ${turn.backend}` : notSent ? " of nobody" : "";
      return [`${handover ? "line" : notice ? "notice" : kind === "error" ? `error${of}` : `end${of}`}: ${message ?? stopReason}`];
    }
    default:
      return [kind];
  }
}

const textsOf = ({ prompt }: Turn) => prompt.map((block) => (block.type === "text" ? block.text : block.type));
/** The record that a message brought, in lines of who said or did what; undefined where it brought none. Whatever comes, only the first block has one. */
function heard(turn: Turn): string[] | undefined {
  const [record = "", ...rest] = textsOf(turn);
  expect(rest.join("\n")).not.toContain(STORY_BEGINS);
  if (!record.startsWith(STORY_BEGINS)) {
    return undefined;
  }
  const lines = record.split("\n").slice(1, -2);
  return lines.map((line) => JSON.parse(line) as Record<string, string>).map(({ who, wrote, said, did, end }) => `${who}: ${wrote ?? said ?? `${did}, ${end}`}`);
}
const wordsOf = (turn: Turn) => textsOf(turn).slice(heard(turn) ? 1 : 0);

/** A chat in which Claude began with a message, as its limit comes. */
async function working(options: Parameters<typeof monad>[0] = {}, more: Parameters<Monad["session"]>[1] = {}) {
  const s = monad({ list: [CODEX], ...options });
  const id = await s.session(CLAUDE, more);
  const turn = await s.ask(id, "Mend it.");
  turn.says("I look.");
  return { ...s, id, turn };
}
const BEGUN = ["person: Mend it.", "says: I look."];

describe("where nobody is on the list", () => {
  const noList = async (options: Parameters<typeof monad>[0]) => {
    const s = monad(options);
    const id = await s.session();
    await s.say(id, "one");
    const turn = await s.ask(id, "two");
    s.send(id, "three");
    turn.says(SAID);
    turn.end(atLimit());
    await s.isOver(id);
    const events = s.store.replay(id).map(({ kind, payload }) => JSON.stringify([kind, payload]).replaceAll(id, "id").replace(/"(monad.sh\/promptId|messageId)":"[^"]+"/, ""));
    return { events: events.slice(1), starts: s.starts.length, closed: s.closed, held: s.manager.queue(id).held, looks: s.world.looks };
  };

  test("a limit is the vendor's error and the end of the turn, as it is without the option", async () => {
    const without = await noList({ without: true });
    expect(without).toMatchObject({ starts: 1, closed: [], held: true });
    expect(without.events.at(-1)).toBe(`["error",{"message":"${SAID}","turn":{"backend":"claude-acp"},"limit":{"name":"Claude","until":"${UNTIL}","next":"off"}}]`);
    for (const options of [{}, { list: [] }, { list: [CLAUDE] }, { without: true, list: [CODEX] }]) {
      expect(await noList(options)).toEqual(without);
    }
  });
});

describe("at a limit", () => {
  test("the next AI goes on in the same turn, with the record and the message once", async () => {
    const { id, turn, ...s } = await working();
    s.vendors["codex-acp"] = { tokens: 7 };
    turn.says(`${SAID}\n`);
    const second = await s.nextTurn(() => turn.end(atLimit()));
    second.says("Mended.");
    second.end();
    await s.isOver(id);
    expect(s.log(id)).toEqual([...BEGUN, `says: ${SAID}\n`, CODEX_GOES_ON, "says: Mended.", "end of codex-acp: end_turn"]);
    expect([s.turns.length, heard(second), wordsOf(second)]).toEqual([2, ["Claude: I look."], ["Mend it."]]);
    expect(textsOf(second)[0]?.split("\n")[0]).toContain("this chat was with Claude before, which reached its limit. You go on with it.");
    expect(textsOf(second)[0]?.split("\n").at(-1)).toContain("Claude had begun with the message below.");
    // Claude's own sentence about its limit is in the chat, and not in what Codex reads.
    expect(s.store.replayKinds(id, ["error"]).map(({ payload }) => payload)).toEqual([
      {
        message: CODEX_GOES_ON.slice("line: ".length),
        notice: true,
        handover: { why: "limit", from: { backend: "claude-acp", name: "Claude" }, to: { backend: "codex-acp", name: "Codex" }, until: UNTIL, said: SAID, prompt: 2 },
      },
    ]);
    // What Claude used nobody knows, so the turn's count is a part.
    expect(s.store.replayKinds(id, ["turn_ended"])[0]?.payload).toEqual({
      stopReason: "end_turn",
      turn: { backend: "codex-acp", tokens: [{ input: 7, cached: 0, cacheWrite: 0, output: 1 }], partial: true },
    });
    expect([s.has(id), s.store.get(id)?.status, s.closed, s.starts.map(({ record: { backend, agentSessionId } }) => [backend, agentSessionId])]).toEqual([
      "codex-acp",
      "idle",
      ["claude-acp"],
      [["claude-acp", undefined], ["codex-acp", undefined]],
    ]);
    expect([s.row(id, CLAUDE), s.row(id, CODEX)]).toEqual([
      expect.objectContaining({ agentSessionId: "claude-acp 1", first: true, limitedUntil: UNTIL, leftAt: expect.any(String), behind: expect.any(Number) }),
      expect.not.objectContaining({ behind: expect.anything() }),
    ]);

    const third = await s.say(id, "And now?");
    expect([third.record.backend, textsOf(third), s.starts.length, s.store.get(id)?.agentSessionId]).toEqual(["codex-acp", ["And now?"], 2, "codex-acp 2"]);
  });

  test("every one of them goes on for every other, with what the list has for it", async () => {
    const all = [CLAUDE, CODEX, OPENCODE, LOCAL];
    for (const from of all) {
      for (const to of [...all, LOOP].filter((each) => each !== from)) { // monad's own loop has no limit that it could reach.
        const s = monad({ list: [{ ...to, effort: "high" }] });
        const id = await s.session(from);
        const turn = await s.ask(id, "Mend it.");
        const second = await s.nextTurn(() => turn.end(atLimit()));
        expect([second.record.backend, second.record.model, second.record.effort, heard(second), wordsOf(second)]).toEqual([to.backend, to.model, "high", undefined, ["Mend it."]]); // Nothing was done yet.
        second.end();
        await s.isOver(id);
        expect(s.log(id).slice(1)).toEqual([`line: ${from.name} ${atItsLimit(UNTIL)}. ${to.name} goes on here with your message.`, `end of ${to.backend}: end_turn`]);
        expect(s.store.get(id)).toMatchObject({ backend: to.backend, model: to.model, effort: "high", permissions: undefined });
        // The door of a local model goes by this (chatOf in apps/daemon/src/main.ts).
        expect(s.store.agreed(id).get("ollama")).toBe(from === LOCAL || to === LOCAL ? "this computer" : undefined);
      }
    }
  });

  test("one whose vendor does not say until when is named so, and the chat with it stays away from that one", async () => {
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX] });
    const second = await s.nextTurn(() => turn.end(new LimitReachedError(-32603, "limit", undefined)));
    second.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).slice(2)).toEqual([
      "line: Claude is at its limit and did not say until when. Codex goes on here with your message.",
      `error of codex-acp: Codex ${atItsLimit(UNTIL)}. Nobody could take over: Claude reached its limit in this chat before. ${NOT_FINISHED} For Claude run this first: monad back ${id}`,
    ]);
  });

  test("whoever sent the message at the computer gets the next one's answer, or the one sentence with the vendor's code", async () => {
    const s = monad({ list: [CODEX] });
    const id = await s.session();
    const prompt = () => s.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "Mend it." }] });
    let answer = prompt();
    await until(() => s.turns.length === 1, "the turn");
    (await s.nextTurn(() => s.turns[0]?.end(atLimit()))).end("max_tokens");
    expect(await answer).toEqual({ stopReason: "max_tokens" });
    answer = prompt();
    await until(() => s.turns.length === 3, "the next turn");
    s.turns[2]?.end(atLimit());
    const error = (await answer.catch((error) => error)) as RequestError;
    expect([error instanceof LimitReachedError, error.code, error.data]).toEqual([true, -32003, { errorKind: "rate_limit", poolId: "plan" }]);
    expect([error.message]).toEqual(s.store.replayKinds(id, ["error"]).slice(-1).map(({ payload }) => (payload as ErrorPayload).message));
  });

  test("calls that Claude did not end are ended in the log before the record is made, and no other one", async () => {
    const { id, turn, ...s } = await working();
    await s.isOver(await s.session()); // Another session's calls are its own.
    for (const call of ["a", "b", "c"]) {
      turn.hooks.onUpdate(toolCall(id, call, `npm run ${call}`) as never);
    }
    turn.hooks.onUpdate(toolUpdate(id, "b") as never);
    turn.hooks.onUpdate({ sessionId: id, update: { sessionUpdate: "tool_call_update", toolCallId: "c", status: "in_progress" } });
    const second = await s.nextTurn(() => turn.end(atLimit()));
    expect(s.log(id).slice(5)).toEqual(["call b: completed", "call c: in_progress", "call a: failed, cut off", "call c: failed, cut off", CODEX_GOES_ON]);
    expect(heard(second)).toEqual(["Claude: I look.", "Claude: npm run a, unknown", "Claude: npm run b, completed", "Claude: npm run c, unknown"]);
    second.end();
  });

  test("the sentence about the limit is found in the chat also where the error has an introduction to it", async () => {
    for (const [inChat, error, said] of [
      [`So far. ${SAID}`, SAID, SAID],
      [SAID, `Error running remote compact task: ${SAID}`, SAID],
      [`Error running remote compact task: ${SAID}`, `Error running remote compact task: ${SAID}`, `Error running remote compact task: ${SAID}`],
      ["Something else.", SAID, undefined],
    ] as const) {
      const { id, turn, ...s } = await working();
      turn.says(inChat);
      (await s.nextTurn(() => turn.end(atLimit(UNTIL, error)))).end();
      await s.isOver(id);
      expect((s.store.replayKinds(id, ["error"])[0]?.payload as ErrorPayload).handover?.said).toBe(said);
    }
  });

  test("the third goes on where the second is at its limit too, and no message goes back to one that was", async () => {
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX, OPENCODE] });
    const second = await s.nextTurn(() => turn.end(atLimit()));
    second.says("I mend.");
    const soon = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    const third = await s.nextTurn(() => second.end(atLimit(soon)));
    third.says("Mended.");
    third.end();
    await s.isOver(id);
    expect(s.log(id)).toEqual([
      ...BEGUN,
      CODEX_GOES_ON,
      "says: I mend.",
      `line: Codex ${atItsLimit(soon)}. ${CLAUDE_AT_LIMIT.slice(0, -1)}, so opencode goes on here with your message.`,
      "says: Mended.",
      "end of opencode-acp: end_turn",
    ]);
    expect([heard(third), wordsOf(third), s.closed]).toEqual([["Claude: I look.", "Codex: I mend."], ["Mend it."], ["claude-acp", "codex-acp"]]);
  });

  test("nobody is left: one error says of each why, the chat stays with who had the message last, and what waits is held", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX, OPENCODE] });
    s.world.not[OPENCODE.ai] = "is not signed in";
    const second = await s.nextTurn(() => turn.end(atLimit(past)));
    s.send(id, "And then that.");
    second.end(atLimit());
    await s.isOver(id);
    // Claude's own time has come meanwhile, and only a person brings it back.
    expect(s.log(id).at(-1)).toBe(
      `error of codex-acp: Codex ${atItsLimit(UNTIL)}. Nobody could take over: Claude reached its limit in this chat before, opencode is not signed in. ${NOT_FINISHED} Claude should work again: monad back ${id}`,
    );
    expect([s.has(id), s.store.get(id)?.status, s.manager.queue(id).held, s.turns.length]).toEqual(["codex-acp", "idle", true, 2]);
    expect(JSON.stringify(s.store.replay(id))).not.toContain("notSent");
  });

  test("nobody is left: those who were at their limit here before are for a person to bring back, also once they work", async () => {
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX, OPENCODE] });
    const second = await s.nextTurn(() => turn.end(atLimit()));
    const third = await s.nextTurn(() => second.end(atLimit(new Date(Date.now() - 60_000).toISOString())));
    third.end(atLimit());
    await s.isOver(id);
    const ending = `Nobody could take over: ${CLAUDE_AT_LIMIT.slice(0, -1)}, Codex reached its limit in this chat before. ${NOT_FINISHED} For Claude or Codex run this first: monad back ${id}`;
    expect(s.log(id).at(-1)).toBe(`error of opencode-acp: opencode ${atItsLimit(UNTIL)}. ${ending}`);

    // That is what it takes, and then Codex goes on again.
    await s.manager.goBack(id);
    const again = await s.ask(id, "Mend it now.");
    const last = await s.nextTurn(() => again.end(atLimit()));
    expect([again.record.backend, last.record.backend]).toEqual(["claude-acp", "codex-acp"]);
    last.end();
  });

  test("a list with nobody but the one that stands in leaves the vendor's words, and says when the first one should work again", async () => {
    const past = new Date(Date.now() - 60_000).toISOString();
    for (const [until, list, more] of [
      [past, [CODEX], (id: string) => `. Claude should work again: monad back ${id}`],
      [UNTIL, [CODEX], () => ""],
      [undefined, [CODEX], () => ""],
      [past, [], () => ""],
    ] as Array<[string | undefined, NextAi[], (id: string) => string]>) {
      const { id, turn, ...s } = await working();
      const second = await s.nextTurn(() => turn.end(until === undefined ? new LimitReachedError(-32603, "limit", undefined) : atLimit(until)));
      s.store.next.set(list);
      second.end(atLimit());
      await s.isOver(id);
      expect([s.log(id).at(-1), s.starts.length, s.has(id)]).toEqual([`error of codex-acp: ${SAID}${more(id)}`, 2, "codex-acp"]);
    }
  });

  test("the first one stays as it is where nobody can go on, and has the next message", async () => {
    const { id, turn, ...s } = await working({ list: [CODEX, LOOP] });
    Object.assign(s.world.not, { [CODEX.ai]: "is not signed in", [LOOP.ai]: "does not answer" });
    turn.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).slice(2)).toEqual([
      `error of claude-acp: ${CLAUDE_AT_LIMIT} Nobody could take over: Codex is not signed in, qwen3:8b in monad does not answer. ${NOT_FINISHED}`,
    ]);
    const again = await s.say(id, "Mend it now.");
    expect([again.record.backend, textsOf(again), s.starts.length, s.closed, s.store.next.ofSession(id)]).toEqual(["claude-acp", ["Mend it now."], 1, [], []]);
  });

  test("any other failure is the end of the turn as ever, before and after the change", async () => {
    const { id, turn, ...s } = await working();
    turn.end(new RequestError(-32003, "no money"));
    await s.isOver(id);
    (await s.nextTurn(() => void s.ask(id, "Again.").then((turn) => turn.end(atLimit())))).says("");
    await until(() => s.turns.length === 3, "Codex");
    s.turns[2]?.end(new Error("it fell over"));
    await s.isOver(id);
    expect(s.log(id).filter((line) => line !== "says: ")).toEqual([...BEGUN, "error of claude-acp: no money", "person: Again.", CODEX_GOES_ON, "error of codex-acp: it fell over"]);
    expect([s.starts.length, s.has(id), s.row(id, CODEX)?.behind]).toEqual([2, "codex-acp", 0]);
  });
});

describe("who is passed over, and is named with the reason", () => {
  const passes = async (list: NextAi[], why: string, prepare: (s: Monad, id: string) => unknown = () => {}, text = "Mend it.") => {
    const s = monad({ list: [...list, OPENCODE] });
    const id = await s.session();
    await prepare(s, id);
    const turn = await s.ask(id, text);
    (await s.nextTurn(() => turn.end(atLimit()))).end();
    await s.isOver(id);
    expect(s.log(id).filter((line) => line.startsWith("line: "))).toEqual([`line: ${CLAUDE_AT_LIMIT} ${why}, so opencode goes on here with your message.`]);
    expect([s.starts.map(({ record }) => record.backend), s.has(id)]).toEqual([["claude-acp", "opencode-acp"], "opencode-acp"]);
    return { ...s, id };
  };

  test("one that cannot work now", async () => {
    await passes([CODEX], "Codex is not signed in", (s) => Object.assign(s.world.not, { [CODEX.ai]: "is not signed in" }));
    await passes([CODEX, LOCAL], "Codex is not signed in, qwen3:8b does not answer", (s) => Object.assign(s.world.not, { [CODEX.ai]: "is not signed in", [LOCAL.ai]: "does not answer" }));
  });

  test("one that leads to another place than the person agreed to, or is gone from the settings", async () => {
    await passes([CODEX], "Codex is set up in another way than you agreed to", (s) => Object.assign(s.world.marks, { [CODEX.ai]: "a server of somebody's" }));
    const { world } = await passes([LOCAL], "qwen3:8b is not set up any more", (s) => Object.assign(s.world.marks, { [LOCAL.ai]: undefined }));
    expect(world.looks).toEqual([[OPENCODE.ai, false]]); // Nobody asks it how it is.
  });

  test("one that cannot be looked at, and one that says nothing for too long", async () => {
    const { world } = await passes([CODEX], "Codex could not be looked at", (s) => {
      s.world.looking = (ai) => (ai === CODEX.ai ? Promise.reject(new Error("no such file /Users/somebody")) : undefined);
    });
    expect([logged.some((line) => line.includes("no such file")), world.looks.length]).toEqual([true, 2]);
    const s = monad({ list: [CODEX], nextStartMs: 20 });
    s.world.looking = () => gate().wait();
    const id = await s.session();
    (await s.ask(id, "Mend it.")).end(atLimit());
    await s.isOver(id);
    expect(s.log(id).at(-1)).toContain("Nobody could take over: Codex could not be looked at.");
  });

  test("one that could not be looked at, or not in its time, is not looked at again at the same limit, and at the next one it is", async () => {
    for (const look of [() => Promise.reject(new Error("no such file")), () => gate().wait()]) {
      const { id, turn, ...s } = await working({ list: [CODEX, LOCAL, OPENCODE], nextStartMs: 200 });
      s.world.looking = (ai) => (ai === CODEX.ai ? look() : undefined);
      s.vendors["claude-local"] = {
        starting: () => {
          throw new Error("it does not start");
        },
      };
      const second = await s.nextTurn(() => turn.end(atLimit()));
      expect(s.world.looks.map(([ai]) => ai)).toEqual([CODEX.ai, LOCAL.ai, OPENCODE.ai]);
      // That one can work on the message for hours. A computer that slept is awake by then, and who did not start stays out.
      s.world.looking = undefined;
      const third = await s.nextTurn(() => second.end(atLimit()));
      third.end();
      await s.isOver(id);
      expect(s.world.looks.slice(3).map(([ai]) => ai)).toEqual([CODEX.ai]);
      expect(s.log(id).slice(2)).toEqual([
        `line: ${CLAUDE_AT_LIMIT} Codex could not be looked at, qwen3:8b could not start, so opencode goes on here with your message.`,
        `line: opencode ${atItsLimit(UNTIL)}. Codex goes on here with your message.`, // Who stands behind it in the list is no reason for it.
        "end of codex-acp: end_turn",
      ]);
    }
  });

  test("Codex, for which the message would be a command and for Claude is none", async () => {
    await passes([CODEX], "Codex would take your message for a command", undefined, "/ review what you did");
  });

  test("one that is at its limit still, though the person brought the first one back", async () => {
    const later = new Date(Date.now() + 50 * HOUR_MS).toISOString();
    const { id, turn, ...s } = await working({ list: [CODEX, OPENCODE] });
    const second = await s.nextTurn(() => turn.end(atLimit()));
    (await s.nextTurn(() => second.end(atLimit(later)))).end();
    await s.isOver(id);
    await s.manager.goBack(id);
    const again = await s.ask(id, "Once more.");
    (await s.nextTurn(() => again.end(atLimit()))).end();
    await s.isOver(id);
    expect(s.log(id).at(-2)).toBe(`line: ${CLAUDE_AT_LIMIT} Codex ${atItsLimit(later)}, so opencode goes on here with your message.`);
  });

  test("whether the message has a picture is said as each is looked at", async () => {
    const { id, turn, ...s } = await working({ list: [CODEX, OPENCODE] });
    turn.end();
    await s.isOver(id);
    const picture = jpeg();
    s.manager.attachments.keep(picture);
    s.world.not[CODEX.ai] = "sees no pictures";
    const attachments = [{ sha256: sha256Hex(picture), name: "Shot.jpg" }] as never;
    const again = await s.ask(id, "What is this?", { attachments });
    const second = await s.nextTurn(() => again.end(atLimit()));
    expect([s.world.looks, second.record.backend, wordsOf(second)]).toEqual([[[CODEX.ai, true], [OPENCODE.ai, true]], "opencode-acp", ["image", "What is this?"]]);
    second.end();
  });
});

describe("a chat in which nobody takes over", () => {
  const stays = async (options: Parameters<typeof working>[0], more: Parameters<typeof working>[1], text = "Mend it.", act: (s: Monad, id: string) => unknown = () => {}) => {
    const s = monad({ list: [CODEX], ...options });
    const id = await s.session(CLAUDE, more);
    await act(s, id);
    const turn = await s.ask(id, text, { signed: true });
    turn.end(atLimit());
    await s.isOver(id);
    expect([s.starts.length, s.world.looks, s.has(id), s.closed]).toEqual([1, [], "claude-acp", []]);
    return s.log(id).at(-1);
  };
  const AS_EVER = `error of claude-acp: ${SAID}`;

  test("is one for a review or a fix, of a pull request, or of another session's", async () => {
    expect(await stays({}, { mode: "review", trust: "trusted" })).toBe(AS_EVER);
    expect(await stays({}, { mode: "fix", trust: "trusted" })).toBe(AS_EVER);
    const pr = { repo: "a/b", number: 1, url: "https://github.com/a/b/pull/1", headSha: "c", baseRef: "main", baseSha: "d", title: "A change" };
    expect(await stays({}, { pr })).toBe(AS_EVER);
    const isAnothers = async (s: Monad, id: string) => {
      const db = new Database(join(s.home, "monad.db"));
      db.query("UPDATE sessions SET parent_id = ? WHERE id = ?").run(crypto.randomUUID(), id);
      db.close();
    };
    expect(await stays({}, {}, "Mend it.", isAnothers)).toBe(AS_EVER);
  });

  test("is one with a command, and a path is none", async () => {
    expect(await stays({}, {}, "/compact")).toBe(AS_EVER);
    const { id, ...s } = await working();
    s.turns[0]?.end();
    await s.isOver(id);
    const turn = await s.ask(id, "/usr/local/bin is a path");
    expect(wordsOf(await s.nextTurn(() => turn.end(atLimit())))).toEqual(["/usr/local/bin is a path"]);
    s.turns.at(-1)?.end();
  });

  test("is one in a folder that the person did not agree to, and says how they do where only that is missing", async () => {
    const not = (s: Monad) => Object.assign(s.world, { allowed: false });
    const cwd = mkdtempSync(join(tmpdir(), "monad-next-folder-"));
    cleanups.push(() => rmSync(cwd, { recursive: true, force: true }));
    // Below the top of a repository, or in none, monad would refuse the command.
    const only = "Another AI takes over only in a chat that was started in a registered folder, and that is always the top of a git repository.";
    expect(await stays({}, { cwd }, "Mend it.", not)).toBe(`${AS_EVER}. ${only}`);
    mkdirSync(join(cwd, ".git"));
    expect(await stays({}, { cwd }, "Mend it.", not)).toBe(`error of claude-acp: ${onlyRegistered(SAID, cwd, true)}`);
    expect(await stays({}, { mode: "review", trust: "trusted" }, "Mend it.", not)).toBe(AS_EVER);
    // A phone picked this one, and registering is not what keeps another AI out of it.
    expect(await stays({}, {}, "Mend it.", (s, id) => {
      not(s);
      s.store.writing.setOrigin({ sessionId: id, kind: "folder", path: join(s.home, "repo"), projectId: "p" } as never);
    })).toBe(AS_EVER);
  });

  test("is one whose mode is being switched as the limit comes", async () => {
    const { id, turn, ...s } = await working();
    const held = gate();
    s.vendors["claude-acp"] = { switching: held.wait };
    const switched = s.manager.setMode(id, "review");
    await held.reached;
    turn.end(atLimit());
    await s.isOver(id);
    held.go();
    await switched;
    expect([s.log(id).at(-1), s.starts.length, s.store.get(id)?.mode]).toEqual([AS_EVER, 1, "review"]);
  });
});

describe("what the event that ends a turn at a limit says beside its sentence", () => {
  const CLAUDES = { name: "Claude", until: UNTIL };
  /** What the last event of a chat says of the limit, where that one ended the turn with an error, and the words that go with it. */
  const endOf = (s: Pick<Monad, "store">, id: string) => {
    const { kind, payload } = s.store.replay(id).at(-1) as EventRecord;
    const { message, limit, turn, notice } = ErrorPayloadSchema.parse(payload);
    expect([kind, turn !== undefined, notice]).toEqual(["error", true, undefined]);
    return [limit, message];
  };
  /** The same after a message that meets Claude's limit. */
  const atClaudes = async (options: Parameters<typeof monad>[0], act: (s: Monad, id: string) => unknown = () => {}, more: Parameters<Monad["session"]>[1] = {}, text = "Mend it.") => {
    const s = monad(options);
    const id = await s.session(CLAUDE, more);
    await act(s, id);
    (await s.ask(id, text, { signed: true })).end(atLimit());
    await s.isOver(id);
    return endOf(s, id);
  };

  test("is off where no other AI is on the list, whatever the chat is, and the words are the vendor's", async () => {
    for (const options of [{ without: true }, { without: true, list: [CODEX] }, {}, { list: [] }, { list: [CLAUDE] }]) {
      expect([options, ...(await atClaudes(options))]).toEqual([options, { ...CLAUDES, next: "off" }, SAID]);
    }
    expect(await atClaudes({ list: [] }, undefined, { mode: "review", trust: "trusted" })).toEqual([{ ...CLAUDES, next: "off" }, SAID]);
  });

  test("is off for one that stands in and is the only one on the list, and has no time where none is known", async () => {
    for (const [until, more] of [[UNTIL, ""], [new Date(Date.now() - 60_000).toISOString(), ". Claude should work again: monad back "]] as const) {
      const { id, turn, ...s } = await working();
      const second = await s.nextTurn(() => turn.end(atLimit(until)));
      second.end();
      await s.isOver(id);
      (await s.ask(id, "And that.")).end(new LimitReachedError(-32603, "limit", undefined));
      await s.isOver(id);
      expect(endOf(s, id)).toEqual([{ name: "Codex", next: "off" }, more === "" ? "limit" : `limit${more}${id}`]);
    }
  });

  test("is off where the list is switched off before anybody has the message", async () => {
    for (const [when, why] of [["sending", "Nobody could take over: Codex was taken off the list or changed there. "], ["closing", "No other AI took over: nobody else is on the list any more. "]] as const) {
      const s = monad({ list: [CODEX] });
      const id = await s.session();
      s.manager.setPermissions(id, "auto", { deviceId: "phone", name: "Phone" });
      const turn = await s.ask(id, "Mend it.", { signed: true, permissions: "auto" }); // So that Claude ends before anybody is looked at.
      s.vendors[when === "sending" ? "codex-acp" : "claude-acp"] = { [when]: () => s.store.next.set([]) };
      turn.end(atLimit());
      await s.isOver(id);
      expect(endOf(s, id)).toEqual([{ ...CLAUDES, next: "off" }, expect.stringContaining(why)]);
    }
  });

  test("is nobody where there is one and none could, by the name and the time of the one that is at its limit now", async () => {
    const not = (s: Monad) => Object.assign(s.world.not, { [CODEX.ai]: "is not signed in" });
    expect(await atClaudes({ list: [CLAUDE, CODEX] }, not)).toEqual([{ ...CLAUDES, next: "nobody" }, `${CLAUDE_AT_LIMIT} Nobody could take over: Codex is not signed in. ${NOT_FINISHED}`]);
    // Of two at their limit it is the one that had the message last.
    const soon = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX] });
    (await s.nextTurn(() => turn.end(atLimit()))).end(atLimit(soon));
    await s.isOver(id);
    expect(endOf(s, id)).toEqual([{ name: "Codex", until: soon, next: "nobody" }, expect.stringContaining(`Codex ${atItsLimit(soon)}. Nobody could take over: Claude `)]);
  });

  test("is nobody, and names who is at the limit, where the next one turns out never to have had the message", async () => {
    for (const list of [[CODEX], [CLAUDE, CODEX]]) {
      const { id, turn, ...s } = await working({ list });
      s.vendors["codex-acp"] = { sent: () => s.turns.at(-1)?.end(new BackendSetupError("it ended", "Codex ended before it had the message")) };
      turn.end(atLimit());
      await s.isOver(id);
      // Codex has the chat by then and is at no limit.
      expect([s.has(id), ...endOf(s, id)]).toEqual(["codex-acp", { ...CLAUDES, next: "nobody" }, expect.stringContaining("Nobody could take over: Codex ended before it had the message.")]);
    }
  });

  test("is nobody where one was ready and did not get the chat for another reason than what kind of chat that is", async () => {
    for (const [change, why] of [
      [(s: Monad) => s.manager.gateQueue(() => "hold"), "a phone cannot write to this session any more"],
      [(s: Monad) => void spyOn(s.store.next, "passOn").mockImplementation(() => { throw new Error("database is locked"); }), "monad could not write to its database"],
      [(s: Monad, id: string) => s.store.next.passOn(id, { was: CLAUDE, to: OPENCODE }), "another monad gave this session to another AI meanwhile"],
      // Codex has the chat by then and is the only one on the list, and still it is another one than the one at its limit.
      [(s: Monad, id: string) => s.store.next.passOn(id, { was: CLAUDE, to: CODEX }), "another monad gave this session to another AI meanwhile"],
    ] as const) {
      const { id, turn, ...s } = await working();
      s.vendors["codex-acp"] = { sending: () => change(s as unknown as Monad, id) };
      turn.end(atLimit());
      await s.isOver(id);
      expect(endOf(s, id)).toEqual([{ ...CLAUDES, next: "nobody" }, expect.stringContaining(`No other AI took over: ${why}.`)]);
    }
  });

  test("is not_here in a chat or with a message that the list is not for", async () => {
    const list = [CODEX];
    const pr = { repo: "a/b", number: 1, url: "https://github.com/a/b/pull/1", headSha: "c", baseRef: "main", baseSha: "d", title: "A change" };
    const not = (s: Monad) => Object.assign(s.world, { allowed: false });
    const isAnothers = (s: Monad, id: string) => {
      const db = new Database(join(s.home, "monad.db"));
      db.query("UPDATE sessions SET parent_id = ? WHERE id = ?").run(crypto.randomUUID(), id);
      db.close();
    };
    const isPicked = (s: Monad, id: string) => {
      not(s);
      s.store.writing.setOrigin({ sessionId: id, kind: "folder", path: join(s.home, "repo"), projectId: "p" } as never);
    };
    for (const end of [
      await atClaudes({ list }, undefined, { mode: "review", trust: "trusted" }),
      await atClaudes({ list }, undefined, { mode: "fix", trust: "trusted" }),
      await atClaudes({ list }, undefined, { pr }),
      await atClaudes({ list }, isAnothers),
      await atClaudes({ list }, isPicked),
      await atClaudes({ list }, undefined, {}, "/compact"),
    ]) {
      expect(end).toEqual([{ ...CLAUDES, next: "not_here" }, SAID]);
    }
    expect(await atClaudes({ list }, not)).toEqual([{ ...CLAUDES, next: "not_here" }, expect.stringContaining(`${SAID}. Another AI takes over only in `)]);
  });

  test("is not_here where the chat becomes such a one as the limit comes, or while the next one starts", async () => {
    const { id, turn, ...s } = await working();
    const held = gate();
    s.vendors["claude-acp"] = { switching: held.wait };
    const switched = s.manager.setMode(id, "review");
    await held.reached;
    turn.end(atLimit());
    await s.isOver(id);
    expect(endOf(s, id)).toEqual([{ ...CLAUDES, next: "not_here" }, SAID]);
    held.go();
    await switched;

    for (const [change, why] of [
      [(s: Monad, id: string) => s.manager.setMode(id, "review"), "the mode of this session was switched"],
      [(s: Monad) => Object.assign(s.world, { allowed: false }), "another AI may not go on in this folder any more"],
    ] as const) {
      const { id, turn, ...s } = await working();
      s.vendors["codex-acp"] = { starting: () => change(s as unknown as Monad, id) };
      turn.end(atLimit());
      await s.isOver(id);
      expect(endOf(s, id)).toEqual([{ ...CLAUDES, next: "not_here" }, `${CLAUDE_AT_LIMIT} No other AI took over: ${why}. Your message is not finished. Send it again when you want.`]);
    }
  });

  test("names one of two with one name as the sentences do", async () => {
    const other = entry("opencode-acp", "opencode", { model: "anthropic/claude-x" });
    const s = monad({ list: [other] });
    s.world.not[other.ai] = "is not signed in";
    const id = await s.session(OPENCODE);
    for (const [list, next, words] of [
      [[other], "nobody", `opencode (opencode-acp:openai) ${atItsLimit(UNTIL)}. Nobody could take over: opencode (opencode-acp:anthropic) is not signed in. ${NOT_FINISHED}`],
      [[], "off", SAID],
    ] as const) {
      s.store.next.set([...list]);
      (await s.ask(id, "Mend it.")).end(atLimit());
      await s.isOver(id);
      // With nobody else on the list there is no other one of that name.
      expect(endOf(s, id)).toEqual([{ name: next === "off" ? "opencode" : "opencode (opencode-acp:openai)", until: UNTIL, next }, words]);
    }
  });

  test("is in no other event: no notice of a change or of a command that runs, no error of another kind, and nothing where the turn was stopped", async () => {
    const limits = (s: Pick<Monad, "store">, id: string) => s.store.replay(id).filter(({ payload }) => (payload as ErrorPayload | null)?.limit !== undefined).length;
    const { id, turn, ...s } = await working({ list: [CODEX, OPENCODE] });
    turn.end(new RequestError(-32003, "Server is temporarily limiting requests (not your usage limit)"));
    await s.isOver(id);
    const again = await s.ask(id, "Again.");
    const second = await s.nextTurn(() => again.end(Object.assign(atLimit(), { leftBehind: { stays: { message: "It runs.", notice: true as const }, ends: { message: "It ended.", notice: true as const } } })));
    second.end(new Error("it fell over"));
    await s.isOver(id);
    expect([s.log(id).slice(-3), limits(s, id)]).toEqual([["notice: It ended.", CODEX_GOES_ON, "error of codex-acp: it fell over"], 0]);

    for (const [list, stop] of [[[], "cancel"], [[CODEX], "cancel"], [[CODEX], "shutdown"]] as Array<[NextAi[], "cancel" | "shutdown"]>) {
      const stopped = await working({ list });
      stopped.turn.end(atLimit());
      await (stop === "cancel" ? stopped.manager.cancel(stopped.id) : stopped.manager.shutdown()); // The limit is on its way already.
      await stopped.isOver(stopped.id);
      expect([stopped.log(stopped.id).at(-1), limits(stopped, stopped.id)]).toEqual([`error of claude-acp: ${SAID}`, 0]);
    }

    const later = await working();
    const look = gate();
    later.world.looking = look.wait;
    later.turn.end(atLimit());
    await look.reached;
    await later.manager.cancel(later.id);
    await later.isOver(later.id);
    expect([later.log(later.id).slice(-2), limits(later, later.id)]).toEqual([[`notice: ${CLAUDE_AT_LIMIT}`, "end of claude-acp: cancelled"], 0]);
  });
});

/** Where a takeover can be as something else comes: what the vendors and the look at the next one wait for. */
const MOMENTS: Record<string, (s: Monad, wait: () => Promise<void>, first?: string) => void> = {
  "the next one is looked at": (s, wait) => {
    s.world.looking = wait;
  },
  "the first one ends": (s, wait, first = "claude-acp") => {
    s.vendors[first] = { closing: wait };
  },
  "the next one starts": (s, wait) => {
    s.vendors["codex-acp"] = { starting: wait };
  },
  "the next one makes ready to send": (s, wait) => {
    s.vendors["codex-acp"] = { sending: wait };
  },
};

describe("what the one at its limit left behind, which its backend says with the error", () => {
  const STAYS = "A command still runs. It ends with the next Stop.";
  const ENDS = "A command was ended.";
  const leaves = (isSaid = true) =>
    Object.assign(atLimit(), { leftBehind: { stays: { message: STAYS, notice: true as const }, ...(isSaid ? { ends: { message: ENDS, notice: true as const } } : {}) } });

  test("is so where the chat stays with it, and stands before the error", async () => {
    for (const [options, change, error] of [
      [{ without: true }, {}, SAID],
      [{ list: [] }, {}, SAID],
      [{}, { allowed: false }, onlyRegistered(SAID, "/tmp/repo", false)],
      [{}, { not: { [CODEX.ai]: "is not signed in" } }, `${CLAUDE_AT_LIMIT} Nobody could take over: Codex is not signed in. ${NOT_FINISHED}`],
    ] as const) {
      const { id, turn, ...s } = await working(options as Parameters<typeof monad>[0]);
      Object.assign(s.world, change);
      turn.end(leaves());
      await s.isOver(id);
      expect([s.log(id).slice(2), s.closed]).toEqual([[`notice: ${STAYS}`, `error of claude-acp: ${error}`], []]);
    }
  });

  test("is not so where it ends for another one: the chat has what is left to say then, or nothing", async () => {
    for (const [isSaid, ends] of [[true, [`notice: ${ENDS}`]], [false, []]] as const) {
      const { id, turn, ...s } = await working({ list: [CODEX, OPENCODE] });
      const second = await s.nextTurn(() => turn.end(leaves(isSaid)));
      const third = await s.nextTurn(() => second.end(leaves(isSaid)));
      third.end();
      await s.isOver(id);
      expect(s.log(id).slice(2)).toEqual([...ends, CODEX_GOES_ON, ...ends, `line: Codex ${atItsLimit(UNTIL)}. opencode goes on here with your message.`, "end of opencode-acp: end_turn"]);

      // It has ended by the time that the next one turns out not to start.
      const alone = await working();
      alone.vendors["codex-acp"] = {
        starting: () => {
          throw new Error("it does not start");
        },
      };
      alone.turn.end(leaves(isSaid));
      await alone.isOver(alone.id);
      expect(alone.log(alone.id).slice(2)).toEqual([...ends, `error of claude-acp: ${CLAUDE_AT_LIMIT} Nobody could take over: Codex could not start. ${NOT_FINISHED}`]);
    }
  });

  for (const [moment, holdAt] of Object.entries(MOMENTS)) {
    test(`is not so after a Stop, which ends it too, while ${moment}`, async () => {
      const { id, turn, ...s } = await working();
      const held = gate();
      holdAt(s as unknown as Monad, held.wait);
      turn.says(SAID);
      turn.end(leaves());
      await held.reached;
      await s.manager.cancel(id);
      await s.isOver(id);
      expect(s.log(id).slice(3)).toEqual([`notice: ${ENDS}`, "end of claude-acp: cancelled"]);
    });
  }
});

describe("before the next one has the message, while", () => {
  for (const [moment, holdAt] of Object.entries(MOMENTS)) {
    const at = async (options: Parameters<typeof monad>[0] = {}) => {
      const s = await working(options);
      const held = gate();
      holdAt(s, held.wait);
      s.turn.says(SAID); // As Claude Code does it.
      s.turn.end(atLimit());
      await held.reached;
      return { ...s, go: held.go, free: () => {
        s.world.looking = undefined;
        for (const kind of Object.keys(s.vendors)) {
          delete s.vendors[kind];
        }
        held.go();
      } };
    };
    const SO_FAR = [...BEGUN, `says: ${SAID}`];
    /** The next message goes to Claude, in its own conversation, and Codex never had one. */
    const isClaudes = async (s: Monad, id: string) => {
      const turn = await s.say(id, "Go on.");
      expect([turn.record.backend, textsOf(turn), s.turns.filter(({ record }) => record.backend === "codex-acp")]).toEqual(["claude-acp", ["Go on."], []]);
      expect([s.store.get(id)?.agentSessionId, s.store.next.ofSession(id)]).toEqual(["claude-acp 1", []]);
    };

    test(`${moment}, a Stop ends the turn at once, and the chat is the first one's`, async () => {
      const { id, free, ...s } = await at();
      s.send(id, "And that.");
      await s.manager.cancel(id);
      await s.isOver(id);
      const log = [...SO_FAR, "end of claude-acp: cancelled"];
      expect([s.log(id), s.has(id), s.store.get(id)?.status, s.manager.queue(id).held]).toEqual([log, "claude-acp", "idle", true]);
      free();
      await Bun.sleep(20);
      expect(s.log(id)).toEqual(log);
      s.manager.withdraw(id, s.manager.queue(id).prompts[0]?.promptId as string);
      await isClaudes(s as Monad, id);
    });

    test(`${moment}, a Stop says of the limit what the chat does not have yet, since opencode writes no sentence about it`, async () => {
      const ENDED = "end of opencode-acp: cancelled";
      for (const [says, act, ending] of [
        [undefined, "cancel", [`notice: opencode ${atItsLimit(UNTIL)}.`, ENDED]],
        [SAID, "cancel", [ENDED]],
        [undefined, "close", [ENDED, "closed"]],
      ] as const) {
        const s = monad({ list: [CODEX] });
        const id = await s.session(OPENCODE);
        const turn = await s.ask(id, "Mend it.");
        const held = gate();
        holdAt(s, held.wait, "opencode-acp");
        if (says) {
          turn.says(says);
        }
        turn.end(atLimit());
        await held.reached;
        const acted = s.manager[act](id);
        await until(() => s.log(id).includes(ENDED), "the end of the turn");
        held.go();
        await acted;
        expect(s.log(id).slice(says ? 2 : 1)).toEqual([...ending]);
      }
    });

    test(`${moment}, a close is the last word, and no program is left`, async () => {
      const { id, free, ...s } = await at();
      const closing = s.manager.close(id);
      await until(() => s.log(id).includes("end of claude-acp: cancelled"), "the end of the turn");
      free();
      await closing;
      expect(s.log(id)).toEqual([...SO_FAR, "end of claude-acp: cancelled", "closed"]);
      await until(() => s.closed.length === s.starts.length, "the end of every program");
      expect([s.turns.length, s.manager.activeBackends(), s.store.get(id)?.status]).toEqual([1, [], "closed"]);
    });

    test(`${moment}, the end of monadd ends the turn, and the message does not wait for the next monadd`, async () => {
      const { id, free, ...s } = await at();
      const ending = s.manager.shutdown();
      free();
      await ending;
      await s.isOver(id);
      expect([s.log(id), s.manager.queue(id).prompts, s.closed.length]).toEqual([[...SO_FAR, "end of claude-acp: cancelled"], [], s.starts.length]);
      await s.end();
      const next = monad({ home: s.home });
      await isClaudes(next as Monad, id);
    });

    test(`${moment}, monadd dies, and the next one finds the chat with the first AI and sends nothing by itself`, async () => {
      const { id, free, ...s } = await at({ pid: 4242 });
      s.die();
      const next = monad({ home: s.home, pid: 5151, processAlive: () => false });
      next.manager.recoverStates();
      free();
      await Bun.sleep(20);
      expect(next.log(id)).toEqual([...SO_FAR, "error of claude-acp: monad stopped while this session was working, so its turn did not finish"]);
      expect([next.has(id), next.starts.length, next.manager.queue(id).prompts]).toEqual(["claude-acp", 0, []]);
      await isClaudes(next as Monad, id);
    });

    test(`${moment}, another message waits, and goes to whoever has the chat then`, async () => {
      const { id, free, ...s } = await at();
      s.send(id, "And that.");
      expect(s.manager.queue(id).prompts.map(({ text }) => text)).toEqual(["And that."]);
      free();
      await until(() => s.turns.length === 2, "the next AI");
      const third = await s.nextTurn(() => s.turns[1]?.end());
      expect([third.record.backend, textsOf(third), s.starts.length]).toEqual(["codex-acp", ["And that."], 2]);
      third.end();
      await s.isOver(id);
      expect(s.log(id)).toEqual([...SO_FAR, CODEX_GOES_ON, "end of codex-acp: end_turn", "person: And that.", "end of codex-acp: end_turn"]);
    });

    test(`${moment}, another mode is the end of it, with the reason`, async () => {
      const { id, free, ...s } = await at();
      expect((await s.manager.setMode(id, "review")).mode).toBe("review");
      await s.isOver(id);
      const log = [
        ...SO_FAR,
        `error of claude-acp: ${CLAUDE_AT_LIMIT} No other AI took over: the mode of this session was switched. Your message is not finished. Send it again when you want.`,
      ];
      expect([s.log(id), s.has(id)]).toEqual([log, "claude-acp"]);
      free();
      await isClaudes(s as Monad, id);
      expect(s.store.get(id)?.mode).toBe("review");
    });

    test(`${moment}, another model of the first one's is that one's alone`, async () => {
      const { id, free, ...s } = await at();
      s.manager.setOptions(id, { backend: "claude-acp", model: "opus" });
      free();
      await until(() => s.turns.length === 2, "the next AI");
      s.turns[1]?.end();
      await s.isOver(id);
      expect([s.store.get(id)?.model, s.row(id, CLAUDE)?.model, s.turns[1]?.record.model]).toEqual([undefined, "opus", undefined]);
    });

    test(`${moment}, the phone of the message is revoked: it goes to nobody, and what others sent goes on with the first one`, async () => {
      const { id, free, ...s } = await at();
      s.send(id, "From another.", { deviceId: "tablet" });
      s.manager.gateQueue((_record, { deviceId }) => (deviceId === "phone" ? "withdraw" : "start"));
      free();
      await until(() => s.turns.length === 2, "the message of the other phone");
      expect([s.turns[1]?.record.backend, textsOf(s.turns[1] as Turn), s.log(id).slice(3)]).toEqual(["claude-acp", ["From another."], ["end of claude-acp: cancelled", "person: From another."]]);
      s.turns[1]?.end();
    });

    test(`${moment}, the folder is taken off the computer's list, or no phone may write there`, async () => {
      for (const [change, why, when] of [
        [(s: Monad) => Object.assign(s.world, { allowed: false }), "another AI may not go on in this folder any more", "when you want"],
        [(s: Monad) => s.manager.gateQueue(() => "hold"), "a phone cannot write to this session any more", "once a phone may write here again"],
      ] as const) {
        const { id, free, ...s } = await at();
        change(s as unknown as Monad);
        free();
        await s.isOver(id);
        expect(s.log(id).slice(3)).toEqual([`error of claude-acp: ${CLAUDE_AT_LIMIT} No other AI took over: ${why}. Your message is not finished. Send it again ${when}.`]);
        expect([s.has(id), s.manager.queue(id).prompts]).toEqual(["claude-acp", []]);
      }
    });

    test(`${moment}, another monadd on the same database closes the chat, or gives it to another AI`, async () => {
      const closed = await at();
      const other = monad({ home: closed.home });
      other.store.append(closed.id, "closed", null);
      other.store.setStatus(closed.id, "closed");
      closed.free();
      await closed.isOver(closed.id);
      expect([closed.turns.length, closed.store.get(closed.id)?.status, closed.log(closed.id).slice(3)]).toEqual([1, "closed", ["closed", "end of claude-acp: cancelled"]]);

      const moved = await at();
      const second = monad({ home: moved.home });
      second.store.next.passOn(moved.id, { was: CLAUDE, to: OPENCODE });
      moved.free();
      await moved.isOver(moved.id);
      expect([moved.turns.length, moved.has(moved.id), moved.log(moved.id).slice(3)]).toEqual([
        1,
        "opencode-acp",
        [`error of claude-acp: ${CLAUDE_AT_LIMIT} No other AI took over: another monad gave this session to another AI meanwhile. Your message is not finished. Send it again when you want.`],
      ]);
    });
  }

  test("it starts, what it says is kept until the chat is its own, in its order and behind the line", async () => {
    const { id, turn, ...s } = await working();
    const held = gate();
    const seen: Array<Array<string | undefined>> = [];
    s.vendors["codex-acp"] = {
      starting: (hooks) => {
        hooks.onUpdate(chunk(id, "Codex is here.", "m") as never);
        hooks.onError({ message: "A plugin did not load.", notice: true });
        hooks.noteOffer?.({ models: [{ id: "gpt-5.5", name: "GPT-5.5" }] });
      },
      sending: async (hooks) => {
        hooks.onUpdate(chunk(id, "It makes ready.", "m") as never);
        seen.push(s.log(id), [s.store.get(id)?.agentSessionId as string, JSON.stringify(s.store.writing.catalog(id))]);
        seen.push([JSON.stringify(await hooks.requestPermission(permissionRequested(id, "x") as never)), String(hooks.lastVendorMode?.()), String(hooks.replayTurns?.().filter(({ kind }) => kind === "prompt").length)]);
        await held.wait();
      },
    };
    turn.end(atLimit());
    await held.reached;
    expect(seen).toEqual([BEGUN, ["claude-acp 1", undefined], ['{"outcome":{"outcome":"cancelled"}}', "undefined", "1"]]);
    held.go();
    await until(() => s.turns.length === 2, "the next AI");
    expect(s.log(id).slice(2)).toEqual([CODEX_GOES_ON, "says: Codex is here.", "notice: A plugin did not load.", "says: It makes ready."]);
    expect([s.store.get(id)?.agentSessionId, s.store.writing.catalog(id)]).toEqual(["codex-acp 2", { models: [{ id: "gpt-5.5", name: "GPT-5.5" }] }]);
    // From now on a person is asked.
    const asked = s.turns[1]?.hooks.requestPermission(permissionRequested(id, "y") as never);
    expect(s.manager.openQuestions(id)).toBe(1);
    s.turns[1]?.end();
    await s.manager.cancel(id);
    await asked;
  });

  test("it makes ready to send to another address than it began with, another mode is the end of it all the same", async () => {
    let mark = LOCAL.mark;
    const { id, turn, ...s } = await working({ list: [LOCAL], receiverOf: (backend) => (backend === LOCAL.backend ? { mark, ask: LOCAL.ask } : undefined) });
    const held = gate();
    s.vendors["claude-local"] = {
      sending: () => {
        mark = "another server";
      },
      keptBack: held.wait,
    };
    turn.end(atLimit());
    await held.reached;
    await s.manager.setMode(id, "review");
    await s.isOver(id);
    held.go();
    expect(s.log(id).at(-1)).toContain("No other AI took over: the mode of this session was switched.");
    expect([s.starts.length, s.turns.length, s.has(id)]).toEqual([2, 1, "claude-acp"]);
  });

  test("it starts, the mode that the chat has already is no other one", async () => {
    const { id, turn, ...s } = await working();
    const held = gate();
    s.vendors["codex-acp"] = { starting: held.wait };
    turn.end(atLimit());
    await held.reached;
    await s.manager.setMode(id, "interactive");
    held.go();
    await until(() => s.turns.length === 2, "the next AI");
    expect(s.log(id).at(-1)).toBe(CODEX_GOES_ON);
    s.turns[1]?.end();
  });

  test("the next one is looked at, a yes to the first one's checks is its own, and starts nothing for the next one", async () => {
    const cwd = newDir();
    expect(Bun.spawnSync(["git", "init", "-q", cwd]).exitCode).toBe(0);
    writeFileSync(join(cwd, ".monad.yml"), "checks:\n  build:\n    enabled: true\n");
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "x", scripts: { build: "touch built" } }));
    const { id, turn, ...s } = await working({}, { cwd });
    const args = { profile: "full", only: ["build"] };
    const [command = ""] = await plannedCommands(checksBinding(s.store.get(id) as SessionRecord), args);
    const held = gate();
    s.world.looking = held.wait;
    const { toolCall, options } = mcpToolRequest();
    const answer = turn.hooks.requestPermission({ sessionId: id, toolCall: { ...toolCall, rawInput: args }, options });
    await until(() => s.manager.openQuestions(id) === 1, "the question");
    turn.end(atLimit());
    await held.reached;
    s.manager.answerQuestion(s.manager.questions()[0]?.key as string, "allow-once", { kind: "computer" });
    expect(await answer).toEqual({ outcome: { outcome: "selected", optionId: "allow-once" } });
    held.go();
    await until(() => s.turns.length === 2, "the next AI");
    expect(await s.manager.checksRun(id)?.(command)).toBe("nobody allowed this command as it is now");
    s.turns[1]?.end();
  });

  test("it starts, a question of the first one's is taken back, and so is an answer to it", async () => {
    const { id, turn, ...s } = await working();
    const held = gate();
    s.vendors["codex-acp"] = { starting: held.wait };
    const answer = turn.hooks.requestPermission(permissionRequested(id, "x") as never);
    await until(() => s.manager.openQuestions(id) === 1, "the question");
    turn.end(atLimit());
    await held.reached;
    expect([await answer, s.manager.openQuestions(id)]).toEqual([{ outcome: { outcome: "cancelled" } }, 0]);
    held.go();
    await until(() => s.turns.length === 2, "the next AI");
    expect(s.store.get(id)?.status).toBe("running");
    s.turns[1]?.end();
  });
});

describe("as the next one takes the message", () => {
  test("what phones signed for the first one is void before anything is written, and not before the next one takes the message", async () => {
    const s = monad({ list: [CODEX] });
    const id = await s.session();
    const taken: unknown[] = [];
    s.manager.takeBackNumbers(() => taken.push([s.has(id), s.log(id).at(-1)]));
    s.manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
    s.world.not[CODEX.ai] = "is not signed in";
    const turn = await s.ask(id, "Mend it.", { signed: true, permissions: "skip" });
    turn.end(atLimit());
    await s.isOver(id);
    expect([taken, s.manager.permissionsOf(id).permissions]).toEqual([[], "skip"]); // Claude keeps the chat, and what was chosen for it.
    delete s.world.not[CODEX.ai];
    const held = gate();
    s.vendors["codex-acp"] = { sending: held.wait };
    (await s.ask(id, "Once more.", { signed: true, permissions: "skip" })).end(atLimit());
    await held.reached;
    expect(taken).toEqual([]);
    held.go();
    await until(() => s.turns.length === 3, "the next AI");
    expect([taken, s.log(id).slice(-2)]).toEqual([[["claude-acp", "person: Once more."]], ["asks: true, handover", CODEX_GOES_ON]]);
    s.turns[2]?.end();
  });

  test("where any of it cannot be written the chat is the first one's as it was, and the sentence blames nobody on the list", async () => {
    const fails = () => {
      throw new Error("database is locked");
    };
    for (const what of ["the numbers", "the change", "that it asks again"]) {
      const s = monad({ list: [CODEX, OPENCODE] });
      const id = await s.session();
      s.manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
      const turn = await s.ask(id, "Mend it.", { signed: true, permissions: "skip" });
      const failing = what === "the change" ? spyOn(s.store.next, "passOn").mockImplementation(fails) : what === "the numbers" ? undefined : spyOn(s.store, "setPermissions").mockImplementation(fails);
      s.manager.takeBackNumbers(failing ? () => {} : fails);
      turn.end(atLimit());
      await s.isOver(id);
      failing?.mockRestore();
      expect(s.manager.recheckPermissions()).toBe(0); // Nor does a later look at it write that it asks.
      expect([what, ...s.log(id).slice(1)]).toEqual([
        ...[what, "person: Mend it."],
        `error of claude-acp: ${CLAUDE_AT_LIMIT} No other AI took over: monad could not write to its database. Your message is not finished. Send it again when you want.`,
      ]);
      expect([s.has(id), s.turns.length, s.store.next.ofSession(id), s.store.get(id)?.permissions]).toEqual(["claude-acp", 1, [], "skip"]);
      expect([s.starts.map(({ record }) => record.backend), logged.at(-1)]).toEqual([
        ["claude-acp", "codex-acp"],
        `monadd: session ${id} could not go to codex-acp: database is locked`,
      ]);
      // It goes on once monad can write again.
      s.manager.takeBackNumbers(() => {});
      (await s.nextTurn(() => s.send(id, "Mend it now.", { signed: true, permissions: "skip" }))).end(atLimit());
      await until(() => s.turns.length === 3, "the next AI");
      expect([s.has(id), s.log(id).slice(-2)]).toEqual(["codex-acp", ["asks: true, handover", CODEX_GOES_ON]]);
      s.turns[2]?.end();
      await s.isOver(id);
    }
  });

  test("a list that was changed meanwhile counts as it is then", async () => {
    for (const [change, why] of [
      [(s: Monad) => s.store.next.set([OPENCODE]), "Codex was taken off the list or changed there"],
      [(s: Monad) => s.store.next.set([{ ...CODEX, model: "gpt-5.5" }, OPENCODE]), "Codex was taken off the list or changed there"],
      [(s: Monad) => Object.assign(s.world.marks, { [CODEX.ai]: "elsewhere" }), "Codex is set up in another way than you agreed to"],
    ] as const) {
      const { id, turn, ...s } = await working({ list: [CODEX, OPENCODE] });
      s.vendors["codex-acp"] = { sending: () => change(s as unknown as Monad) };
      (await s.nextTurn(() => turn.end(atLimit()))).end();
      await s.isOver(id);
      expect(s.log(id).slice(2)).toEqual([`line: ${CLAUDE_AT_LIMIT} ${why}, so opencode goes on here with your message.`, "end of opencode-acp: end_turn"]);
      expect([s.closed, s.store.next.ofSession(id).map(({ ai }) => ai)]).toEqual([["claude-acp", "codex-acp"], [CLAUDE.ai, OPENCODE.ai]]);
    }
    const { id, turn, ...s } = await working();
    s.vendors["codex-acp"] = { sending: () => s.store.next.set([]) };
    turn.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).at(-1)).toContain("Nobody could take over: Codex was taken off the list or changed there.");
  });

  test("a list that the command line changes in the very last moment counts as it is then", async () => {
    const list = [CODEX, OPENCODE];
    for (const [changed, ends] of [
      [[OPENCODE], `line: ${CLAUDE_AT_LIMIT} Codex was taken off the list or changed there, so opencode goes on here with your message.`],
      [[{ ...CODEX, mark: "elsewhere" }], `error of claude-acp: ${CLAUDE_AT_LIMIT} Nobody could take over: Codex was taken off the list or changed there. ${NOT_FINISHED}`],
    ] as const) {
      const s = monad({ list });
      const id = await s.session();
      s.manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
      const turn = await s.ask(id, "Mend it.", { signed: true, permissions: "skip" });
      let isWritten = false;
      // The numbers are taken back once Codex was judged, and before the chat is written to be its own.
      s.manager.takeBackNumbers(() => {
        if (!isWritten) {
          isWritten = true;
          writeNextAis(join(s.home, "monad.db"), [...changed]);
        }
      });
      turn.end(atLimit());
      await until(() => s.turns.length === 2 || !s.manager.inTurn(id), "the next AI, or the end of the turn");
      // Only a chat that goes to another one asks again. Otherwise what was chosen for the first one stays.
      const moves = changed[0] === OPENCODE;
      expect([isWritten, s.log(id).slice(1)]).toEqual([true, ["person: Mend it.", ...(moves ? ["asks: true, handover"] : []), ends]]);
      expect(s.manager.permissionsOf(id).permissions).toBe(moves ? "ask" : "skip");
      expect([s.turns.slice(1).map(({ record }) => record.backend), s.has(id)]).toEqual(changed[0] === OPENCODE ? [["opencode-acp"], "opencode-acp"] : [[], "claude-acp"]);
      await s.end();
    }
  });

  test("a chat in which nothing asked asks again, and the message that was signed for that goes on", async () => {
    for (const permissions of ["skip", "auto"] as const) {
      const s = monad({ list: [CODEX] });
      const id = await s.session();
      s.manager.setPermissions(id, permissions, { deviceId: "phone", name: "Phone" });
      const turn = await s.ask(id, "Mend it.", { signed: true, permissions });
      const held = gate();
      s.vendors["codex-acp"] = { starting: held.wait };
      expect(s.starts.at(-1)?.record.permissions).toBe(permissions === "auto" ? "auto" : "ask");
      turn.end(atLimit());
      await held.reached;
      expect(s.manager.openQuestions(id)).toBe(0);
      held.go();
      await until(() => s.turns.length === 2, "the next AI");
      expect([s.log(id).slice(1), s.starts.at(-1)?.record.permissions, s.store.get(id)?.permissions]).toEqual([["person: Mend it.", "asks: true, handover", CODEX_GOES_ON], "ask", undefined]);
      const asked = s.turns[1]?.hooks.requestPermission(permissionRequested(id, "y") as never);
      await until(() => s.manager.openQuestions(id) === 1, "the question to a person");
      await s.manager.cancel(id);
      expect(await asked).toEqual({ outcome: { outcome: "cancelled" } });
      await s.isOver(id);
    }
  });

  test("a vendor that decides by itself has ended before anybody is looked at, since nobody signed for what it does from then on", async () => {
    const s = monad({ list: [CODEX, OPENCODE] });
    const id = await s.session();
    s.manager.setPermissions(id, "auto", { deviceId: "phone", name: "Phone" });
    const turn = await s.ask(id, "Mend it.", { signed: true, permissions: "auto" });
    expect(s.closed).toEqual(["claude-acp"]); // The one that asks, which was there first.
    const question = turn.hooks.requestPermission(permissionRequested(id, "x") as never);
    await until(() => s.store.get(id)?.status === "waiting_for_permission", "the question");
    const held = gate();
    const closedAtLook: string[][] = [];
    s.world.looking = async () => {
      closedAtLook.push([...s.closed]);
      await held.wait();
    };
    s.world.not[CODEX.ai] = "is not signed in";
    turn.end(atLimit());
    await held.reached;
    expect([closedAtLook, s.manager.openQuestions(id), s.store.get(id)?.status]).toEqual([[["claude-acp", "claude-acp"]], 0, "running"]);
    expect(await question).toEqual({ outcome: { outcome: "cancelled" } });
    expect([s.manager.askAgain(id), s.log(id).at(-1)]).toEqual([true, "asks: true, person"]);
    held.go();
    await until(() => s.turns.length === 2, "the next AI");
    expect([s.turns[1]?.record.backend, s.log(id).filter((line) => line.startsWith("asks: true")).length, s.closed.length]).toEqual(["opencode-acp", 1, 2]);
    s.turns[1]?.end();
  });

  test("a list that is switched off while such a vendor ends leaves nobody to name", async () => {
    const s = monad({ list: [CODEX] });
    const id = await s.session();
    s.manager.setPermissions(id, "auto", { deviceId: "phone", name: "Phone" });
    const turn = await s.ask(id, "Mend it.", { signed: true, permissions: "auto" });
    s.vendors["claude-acp"] = { closing: () => s.store.next.set([]) };
    turn.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).at(-1)).toBe(`error of claude-acp: ${CLAUDE_AT_LIMIT} No other AI took over: nobody else is on the list any more. Your message is not finished. Send it again when you want.`);
  });

  test("the time without a message counts on where nobody took over", async () => {
    const s = monad({ list: [CODEX] });
    s.world.not[CODEX.ai] = "is not signed in";
    const id = await s.session();
    s.manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
    const before = s.manager.permissionsOf(id).until;
    await Bun.sleep(5);
    (await s.ask(id, "Mend it.", { signed: true, permissions: "skip" })).end(atLimit());
    await s.isOver(id);
    const after = s.manager.permissionsOf(id);
    expect([after.permissions, (after.until as string) > (before as string)]).toEqual(["skip", true]);
  });
});

describe("after the next one has the message", () => {
  const goesOn = async (options: Parameters<typeof monad>[0] = {}) => {
    const s = await working(options);
    const second = await s.nextTurn(() => s.turn.end(atLimit()));
    second.says("I go on.");
    return { ...s, second };
  };
  const SO_FAR = [...BEGUN, CODEX_GOES_ON, "says: I go on."];

  test("a message that waited and is a command to it alone is not sent, and its words are in the chat", async () => {
    const { id, turn, ...s } = await working();
    s.send(id, "/ review what you did");
    s.send(id, "And then that.");
    const second = await s.nextTurn(() => turn.end(atLimit()));
    const third = await s.nextTurn(() => second.end());
    expect([wordsOf(third), s.log(id).slice(3)]).toEqual([
      ["And then that."],
      [
        "end of codex-acp: end_turn",
        "error: A waiting message was not sent. This command works only in Codex's own terminal. The message was: / review what you did",
        "person: And then that.",
      ],
    ]);
    third.end();
  });

  test("a Stop is its Stop", async () => {
    const { id, ...s } = await goesOn();
    await s.manager.cancel(id);
    await s.isOver(id);
    expect([s.log(id), s.has(id), s.row(id, CODEX)?.behind, s.closed]).toEqual([[...SO_FAR, "end of codex-acp: cancelled"], "codex-acp", 0, ["claude-acp"]]);
  });

  test("monadd dies, and the next message brings the record with what was done until then", async () => {
    const { id, ...s } = await goesOn({ pid: 4242 });
    s.die();
    const next = monad({ home: s.home, pid: 5151, processAlive: () => false });
    next.manager.recoverStates();
    expect(next.log(id)).toEqual([...SO_FAR, "error of codex-acp: monad stopped while this session was working, so its turn did not finish"]);
    const turn = await next.say(id, "Go on.");
    expect([turn.record.backend, turn.record.agentSessionId, heard(turn)]).toEqual(["codex-acp", "codex-acp 2", ["person: Mend it.", "Claude: I look.", "Codex: I go on."]]);
  });

  test("it is refused another mode than the one that it has", async () => {
    const { id, second, ...s } = await goesOn();
    expect(String(await s.manager.setMode(id, "review").catch((error) => error))).toEndWith(
      `Codex is only for a session that you talk with. For a review or a fix take Claude Code: claude-acp. To go back to Claude, on the computer: monad back ${id}`,
    );
    second.end();
    await s.isOver(id);
    expect(s.log(id).at(-1)).toBe("end of codex-acp: end_turn");
  });

  test("its program ends for want of work, and starts again in its own conversation", async () => {
    const { id, second, ...s } = await goesOn({ idleEndMs: 30 });
    second.end();
    await until(() => s.closed.includes("codex-acp"), "the idle end");
    const turn = await s.say(id, "And now?");
    expect([turn.record.backend, turn.record.agentSessionId, textsOf(turn)]).toEqual(["codex-acp", "codex-acp 2", ["And now?"]]);
  });

  test("it is brought back after another one went on for it too, in the conversation that it had, and hears the rest", async () => {
    const { id, second, ...s } = await goesOn({ list: [CODEX, OPENCODE] });
    second.end();
    await s.isOver(id);
    await s.manager.goBack(id);
    const back = await s.ask(id, "Once more.");
    expect([back.record.backend, back.record.agentSessionId, heard(back)]).toEqual(["claude-acp", "claude-acp 1", ["Codex: I go on."]]);
    back.says("I look again.");
    const again = await s.nextTurn(() => back.end(atLimit()));
    expect([again.record.backend, again.record.agentSessionId, heard(again), wordsOf(again)]).toEqual(["codex-acp", "codex-acp 2", ["Claude: I look again."], ["Once more."]]);
    again.end();
    await s.isOver(id);
    expect(s.row(id, CODEX)?.behind).toBeUndefined();
  });

  test("it hears everything where the conversation that it had here is lost", async () => {
    const { id, second, ...s } = await goesOn();
    second.end();
    await s.isOver(id);
    await s.manager.goBack(id);
    const back = await s.ask(id, "Once more.");
    s.vendors["codex-acp"] = { starting: (hooks) => hooks.setAgentSessionId("a new one") };
    const again = await s.nextTurn(() => back.end(atLimit()));
    expect([heard(again), s.store.get(id)?.agentSessionId, s.row(id, CODEX)?.behind]).toEqual([["person: Mend it.", "Claude: I look.", "Codex: I go on."], "a new one", 0]);
    again.end();
    await s.isOver(id);
    expect(s.row(id, CODEX)?.behind).toBeUndefined();
  });
});

/** A chat that Codex went on with for Claude, which had the model and the effort of these options, and no turn runs. */
async function stoodIn(options: Parameters<typeof monad>[0] = {}, until: string | undefined = UNTIL) {
  const s = monad({ list: [CODEX], ...options });
  const id = await s.session({ backend: "claude-acp", model: "opus", effort: "high" });
  const turn = await s.ask(id, "Mend it.");
  turn.says("I look.");
  const second = await s.nextTurn(() => turn.end(atLimit(until)));
  second.says("I go on.");
  second.end();
  await s.isOver(id);
  return { ...s, id };
}
const CLAUDE_AGAIN = "line: Claude goes on here from your next message. It hears what Codex did.";

describe("the way back to the first AI", () => {
  const codeOf = async (back: Promise<boolean>) =>
    await back.then(
      (changed) => changed,
      (error: unknown) => (error instanceof SessionWriteError ? error.code : String(error)),
    );

  test("is there before its limit is over too: it has the chat with what it ran on, the log says so in a line, and nothing is sent", async () => {
    const { id, ...s } = await stoodIn();
    const before = s.store.newestSeq(id);
    expect(s.manager.standsIn(s.store.get(id) as SessionRecord)).toEqual({
      first: { backend: "claude-acp", model: "opus", effort: "high", name: "Claude" },
      now: { backend: "codex-acp", name: "Codex" },
      until: UNTIL,
    });
    expect(await s.manager.goBack(id)).toBe(true);
    const [line, ...more] = s.store.replay(id).filter(({ seq }) => seq > before);
    expect([line?.kind, line?.payload, more]).toEqual([
      "error",
      {
        message: "Claude goes on here from your next message. It hears what Codex did.",
        notice: true,
        handover: { why: "back", from: { backend: "codex-acp", name: "Codex" }, to: { backend: "claude-acp", model: "opus", effort: "high", name: "Claude" } },
      },
      [],
    ]);
    expect(s.store.get(id)).toMatchObject({ backend: "claude-acp", model: "opus", effort: "high", agentSessionId: "claude-acp 1", status: "idle" });
    expect([s.turns.length, s.starts.length, s.closed]).toEqual([2, 2, ["claude-acp", "codex-acp"]]);
    expect(s.store.next.ofSession(id).map(({ ai, leftAt, limitedUntil, agentSessionId }) => [ai, leftAt, limitedUntil, agentSessionId])).toEqual([
      ["claude-acp", undefined, undefined, "claude-acp 1"],
      ["codex-acp", undefined, undefined, "codex-acp 2"],
    ]);
    expect(s.manager.standsIn(s.store.get(id) as SessionRecord)).toBeUndefined();
    const turn = await s.say(id, "Thanks.");
    const { backend, model, effort, agentSessionId } = turn.record;
    expect([backend, model, effort, agentSessionId, heard(turn), wordsOf(turn)]).toEqual(["claude-acp", "opus", "high", "claude-acp 1", ["Codex: I go on."], ["Thanks."]]);
    expect(textsOf(await s.say(id, "More."))).toEqual(["More."]);
  });

  test("changes nothing where nobody stands in: in a chat that nobody took over, a second time, and while it works", async () => {
    const { id, ...s } = await stoodIn();
    expect([await s.manager.goBack(id), await s.manager.goBack(id)]).toEqual([true, false]);
    expect(s.log(id).filter((line) => line === CLAUDE_AGAIN)).toHaveLength(1);
    const other = await s.session();
    const turn = await s.ask(other, "one");
    expect([await s.manager.goBack(other), s.log(other)]).toEqual([false, ["person: one"]]);
    turn.end();
    await s.isOver(other);
    await s.manager.close(other);
    expect([await s.manager.goBack(other), s.store.get(other)?.status]).toEqual([false, "closed"]);
    expect(String(await s.manager.goBack("gone").catch((error) => error))).toContain("gone");
  });

  test("two at once are one: whoever comes second waits for the first, and changed nothing", async () => {
    const { id, ...s } = await stoodIn();
    const ends = gate();
    s.vendors["codex-acp"] = { closing: ends.wait };
    const first = codeOf(s.manager.goBack(id));
    await ends.reached;
    const second = codeOf(s.manager.goBack(id, { kind: "device", deviceId: "phone", name: "Phone" }));
    ends.go();
    expect([await first, await second, await codeOf(s.manager.goBack(id))]).toEqual([true, false, false]);
    expect([s.log(id).filter((line) => line === CLAUDE_AGAIN).length, s.closed]).toEqual([1, ["claude-acp", "codex-acp"]]);
  });

  test("names everybody who did something meanwhile, and nobody of the time before", async () => {
    const { id, turn, ...s } = await working({ list: [CODEX, OPENCODE] });
    const does = (next: Turn, end?: Error) => {
      next.says("I go on.");
      next.end(end);
    };
    const second = await s.nextTurn(() => turn.end(atLimit()));
    does(await s.nextTurn(() => does(second, atLimit(undefined))));
    await s.isOver(id);
    await s.manager.goBack(id);
    expect(s.log(id).at(-1)).toBe("line: Claude goes on here from your next message. It hears what Codex and opencode did.");
    s.world.not[CODEX.ai] = "is not signed in";
    const again = await s.ask(id, "Once more.");
    does(await s.nextTurn(() => again.end(atLimit())));
    await s.isOver(id);
    await s.manager.goBack(id);
    expect(s.log(id).at(-1)).toBe("line: Claude goes on here from your next message. It hears what opencode did.");
  });

  test("does not name one that reached its limit before it did anything", async () => {
    const { id, turn, ...s } = await working({ list: [CODEX, OPENCODE] });
    const second = await s.nextTurn(() => turn.end(atLimit()));
    second.says(SAID); // So Codex says it, and nothing is told of it.
    const third = await s.nextTurn(() => second.end(atLimit(undefined)));
    third.says("I go on.");
    third.end();
    await s.isOver(id);
    await s.manager.goBack(id);
    expect(s.log(id).at(-1)).toBe("line: Claude goes on here from your next message. It hears what opencode did.");
    expect(heard(await s.say(id, "Thanks."))).toEqual(["opencode: I go on."]);
  });

  test("does not say that it hears anything where the other one never got the message", async () => {
    const { id, turn, ...s } = await working();
    s.vendors["codex-acp"] = { sent: () => s.turns.at(-1)?.end(new BackendSetupError("it ended", "Codex ended before it had the message")) };
    turn.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).at(-1)).toContain("Nobody could take over: Codex ended before it had the message.");
    await s.manager.goBack(id);
    expect(s.log(id).at(-1)).toBe("line: Claude goes on here from your next message.");
    expect(heard(await s.say(id, "Again please."))).toBeUndefined();
  });

  test("is refused while an answer runs, and while the mode is switched, and changes nothing then", async () => {
    const { id, turn, ...s } = await working();
    const second = await s.nextTurn(() => turn.end(atLimit()));
    const so = s.log(id);
    expect([await codeOf(s.manager.goBack(id)), s.log(id), s.has(id), s.closed]).toEqual(["turn_running", so, "codex-acp", ["claude-acp"]]);
    second.end();
    await s.isOver(id);
    const ends = gate();
    s.vendors["codex-acp"] = { switching: ends.wait };
    const switched = s.manager.setMode(id, "interactive");
    await ends.reached;
    expect([await codeOf(s.manager.goBack(id)), s.has(id)]).toEqual(["turn_running", "codex-acp"]);
    ends.go();
    await switched;
    expect(await codeOf(s.manager.goBack(id))).toBe(true);
  });

  test("is refused in a closed chat, and where somebody closes it meanwhile", async () => {
    const { id, ...s } = await stoodIn();
    const ends = gate();
    s.vendors["codex-acp"] = { closing: ends.wait };
    const two = Promise.all([codeOf(s.manager.goBack(id)), codeOf(s.manager.goBack(id))]);
    await ends.reached;
    const closed = s.manager.close(id);
    expect(await codeOf(s.manager.goBack(id))).toBe("session_closed");
    ends.go();
    await closed;
    expect([await two, await codeOf(s.manager.goBack(id)), s.log(id).at(-1), s.has(id)]).toEqual([["session_closed", "session_closed"], "session_closed", "closed", "codex-acp"]);
  });

  test("ends a fix or a review that the first one cannot do, also one that somebody begins meanwhile, and the line says so", async () => {
    for (const [mode, isMeanwhile] of [["fix", false], ["review", false], ["review", true]] as const) {
      const s = monad({ list: [CLAUDE] });
      const id = await s.session(CODEX);
      const turn = await s.ask(id, "Mend it.");
      const second = await s.nextTurn(() => turn.end(atLimit()));
      second.says("I go on.");
      second.end();
      await s.isOver(id);
      if (!isMeanwhile) {
        await s.manager.setMode(id, mode);
      }
      const ends = gate();
      s.vendors["claude-acp"] = { closing: ends.wait };
      const back = codeOf(s.manager.goBack(id));
      await ends.reached;
      if (isMeanwhile) {
        await s.manager.setMode(id, mode);
      }
      /** The mode as whoever watches the session finds it, as they are told of a change. */
      const seen: unknown[] = [];
      s.manager.observe(({ kind }) => void (kind === "mode" && seen.push(s.store.get(id)?.mode)));
      ends.go();
      expect([await back, s.has(id), seen]).toEqual([true, "codex-acp", ["interactive"]]);
      expect(s.log(id).at(-1)).toBe(
        `line: Codex goes on here from your next message. It hears what Claude did. Codex has no ${mode} mode, so that has ended, and it asks before it does something.`,
      );
      const thanks = await s.say(id, "Thanks.");
      expect([thanks.record.backend, thanks.record.mode, heard(thanks)]).toEqual(["codex-acp", "interactive", ["Claude: I go on."]]);
    }
  });

  test("asks once more, as it writes, whether whoever wants it may: a phone ends no review that somebody begins meanwhile", async () => {
    for (const isJoined of [false, true]) {
      const s = monad({ list: [CLAUDE] });
      const id = await s.session(CODEX);
      const turn = await s.ask(id, "Mend it.");
      (await s.nextTurn(() => turn.end(atLimit()))).end();
      await s.isOver(id);
      s.manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
      const ends = gate();
      s.vendors["claude-acp"] = { closing: ends.wait };
      const judge = () => {
        if (s.store.get(id)?.mode === "review") {
          throw new Error("a phone cannot write here");
        }
      };
      const back = codeOf(s.manager.goBack(id, { kind: "device", deviceId: "phone", name: "Phone" }, judge));
      await ends.reached;
      await s.manager.setMode(id, "review");
      const before = s.log(id);
      // Somebody at the computer wants it as well, and there it can end a review.
      const joined = isJoined ? codeOf(s.manager.goBack(id)) : undefined;
      ends.go();
      expect([await back, await joined]).toEqual(["Error: a phone cannot write here", isJoined ? true : undefined]);
      if (isJoined) {
        expect([s.has(id), s.store.get(id)?.mode]).toEqual(["codex-acp", "interactive"]);
      } else {
        expect([s.log(id), s.has(id), s.store.get(id)?.mode, s.manager.standsIn(s.store.get(id) as SessionRecord)?.now.name]).toEqual([before, "claude-acp", "review", "Claude"]);
        expect(await codeOf(s.manager.goBack(id, undefined, judge))).toBe("Error: a phone cannot write here");
      }
    }
  });

  test("keeps a mode that the first one has", async () => {
    const s = monad();
    const id = await s.session();
    await s.say(id, "Mend it.");
    const on = ({ backend, name }: NextAi) => ({ backend, name });
    const handover = { why: "limit", from: on(CLAUDE), to: on(LOOP) };
    s.store.append(id, "error", { message: "Another one goes on.", notice: true, handover }, () => s.store.next.passOn(id, { was: CLAUDE, to: LOOP }));
    await s.manager.setMode(id, "fix");
    expect([await s.manager.goBack(id), s.has(id), s.store.get(id)?.mode]).toEqual([true, "claude-acp", "fix"]);
    expect(s.log(id).at(-1)).toBe("line: Claude goes on here from your next message.");
  });

  test("does not give back the effort ultracode in a mode that cannot have it, and does where the chat is one to talk with again", async () => {
    const by = { kind: "device", deviceId: "phone", name: "Phone" } as const;
    for (const [modes, effort, more] of [[["fix"], "xhigh", ["options_changed"]], [["fix", "interactive"], "ultracode", []]] as const) {
      const s = monad({ list: [LOOP] });
      const id = await s.session({ ...CLAUDE, model: "opus", effort: "ultracode" });
      const turn = await s.ask(id, "Mend it.");
      (await s.nextTurn(() => turn.end(atLimit()))).end();
      await s.isOver(id);
      for (const mode of modes) {
        await s.manager.setMode(id, mode);
      }
      expect([await s.manager.goBack(id, by), s.store.get(id)]).toMatchObject([true, { backend: "claude-acp", model: "opus", effort, mode: modes.at(-1) }]);
      // The line first, and then what everybody reads of another effort, with who wanted the return.
      const log = s.store.replay(id);
      expect(log.slice(-1 - more.length).map(({ kind }) => kind)).toEqual(["error", ...more]);
      if (more.length > 0) {
        expect(log.at(-1)?.payload).toEqual({ backend: "claude-acp", model: "opus", effort, by: "Phone", deviceId: "phone" });
      }
      expect((await s.ask(id, "Thanks.", { signed: true })).record).toMatchObject({ backend: "claude-acp", effort });
    }
  });

  test("a message that comes while the other one's program ends goes to the first one, behind the line", async () => {
    const { id, ...s } = await stoodIn();
    const ends = gate();
    s.vendors["codex-acp"] = { closing: ends.wait };
    const back = s.manager.goBack(id);
    await ends.reached;
    expect(s.send(id, "Thanks.")).toEqual({ state: "queued" });
    expect(String(await s.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "And this?" }] }).catch((error) => error))).toContain("already in flight");
    const turn = await s.nextTurn(ends.go);
    expect([await back, turn.record.backend, wordsOf(turn), s.log(id).slice(-2)]).toEqual([true, "claude-acp", ["Thanks."], [CLAUDE_AGAIN, "person: Thanks."]]);
    turn.end();
  });

  test("what waits for a message goes on waiting, and is the first one's then", async () => {
    const { id, turn, ...s } = await working();
    const second = await s.nextTurn(() => turn.end(atLimit()));
    s.send(id, "And then that.");
    second.end(new Error("it fell over"));
    await s.isOver(id);
    await s.manager.goBack(id);
    await Bun.sleep(20);
    expect([s.manager.queue(id).held, s.turns.length]).toEqual([true, 2]);
    const third = await s.ask(id, "Go on.");
    const fourth = await s.nextTurn(() => third.end());
    expect([third, fourth].map((each) => [each.record.backend, wordsOf(each)])).toEqual([["claude-acp", ["And then that."]], ["claude-acp", ["Go on."]]]);
    fourth.end();
  });

  test("what waits for another model of the other one's waits for a message then, since the first one has its own", async () => {
    const { id, ...s } = await stoodIn();
    s.vendors["codex-acp"] = {
      sending: () => {
        throw new SessionOptionError("model", "no such model");
      },
    };
    s.send(id, "And then that.");
    await s.isOver(id);
    expect([s.manager.queue(id).heldFor, s.log(id).at(-1)]).toEqual(["choice", "error of nobody: no such model. The message waits: choose another model, and it is sent."]);
    /** What a phone that shows the queue is told, as it is told. */
    const shown: unknown[] = [];
    s.manager.observe(({ kind }) => void (kind === "queue" && shown.push(s.manager.queue(id).heldFor)));
    await s.manager.goBack(id);
    await Bun.sleep(20);
    expect([s.manager.queue(id).heldFor, shown, s.turns.length]).toEqual(["message", ["message"], 2]);
    const third = await s.ask(id, "Go on.");
    expect([third.record.backend, third.record.model, wordsOf(third)]).toEqual(["claude-acp", "opus", ["And then that."]]);
    (await s.nextTurn(() => third.end())).end();
  });

  test("what nothing asked about ends with it, before the line and by whoever wanted the return", async () => {
    for (const [by, log] of [[undefined, { by: "human" }], [{ kind: "device", deviceId: "phone", name: "Phone" }, { deviceId: "phone" }]] as const) {
      const { id, ...s } = await stoodIn();
      s.manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
      await s.manager.goBack(id, by);
      expect([s.log(id).slice(-2), s.store.get(id)?.permissions]).toEqual([["asks: true, handover", CLAUDE_AGAIN], undefined]);
      expect(s.store.replayKinds(id, ["permissions_changed"]).at(-1)?.payload).toMatchObject(log);
    }
  });

  test("leaves the chat with the other one as it was where it cannot be written, and says nothing of a change", async () => {
    for (const what of ["the change", "that it asks again"]) {
      const { id, ...s } = await stoodIn();
      s.manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
      const log = s.log(id);
      const fails = () => {
        throw new Error("database is locked");
      };
      const failing = what === "the change" ? spyOn(s.store.next, "goBack").mockImplementation(fails) : spyOn(s.store, "setPermissions").mockImplementation(fails);
      expect(await codeOf(s.manager.goBack(id))).toBe("Error: database is locked");
      failing.mockRestore();
      expect(s.manager.recheckPermissions()).toBe(0);
      expect([what, s.log(id), s.has(id), s.manager.permissionsOf(id).permissions]).toEqual([what, log, "codex-acp", "skip"]);
      expect([await codeOf(s.manager.goBack(id)), s.log(id).slice(log.length)]).toEqual([true, ["asks: true, handover", CLAUDE_AGAIN]]);
    }
  });

  test("a message that waits until the chat asks goes to the first one, which asks", async () => {
    const { id, ...s } = await stoodIn();
    s.manager.setPermissions(id, "skip", { deviceId: "phone", name: "Phone" });
    s.send(id, "Not like that.", { signed: true, withDenial: true });
    expect([s.manager.queue(id).heldFor, s.turns.length]).toEqual(["asking", 2]);
    const turn = await s.nextTurn(() => s.manager.goBack(id));
    expect([turn.record.backend, turn.record.permissions, wordsOf(turn)]).toEqual(["claude-acp", "ask", ["Not like that."]]);
    turn.end();
  });

  test("the next message is passed on once more where the limit holds still", async () => {
    const { id, ...s } = await stoodIn();
    await s.manager.goBack(id);
    const turn = await s.ask(id, "Once more.");
    const again = await s.nextTurn(() => turn.end(atLimit()));
    expect([again.record.backend, again.record.agentSessionId, heard(again), wordsOf(again)]).toEqual(["codex-acp", "codex-acp 2", undefined, ["Once more."]]);
    again.end();
    await s.isOver(id);
    expect([s.log(id).filter((line) => line === CODEX_GOES_ON).length, s.manager.standsIn(s.store.get(id) as SessionRecord)?.until]).toEqual([2, UNTIL]);
  });

  test("the first one hears all of the chat where its conversation is gone, and its backend knows that as it says so", async () => {
    const { id, ...s } = await stoodIn();
    await s.manager.goBack(id);
    let hears: boolean | undefined;
    s.vendors["claude-acp"] = {
      starting: (hooks) => {
        hooks.setAgentSessionId("a new one");
        hears = hooks.hearsRecord?.();
      },
    };
    const turn = await s.ask(id, "Thanks.");
    expect([hears, heard(turn), s.row(id, CLAUDE)?.behind]).toEqual([true, ["person: Mend it.", "Claude: I look.", "Codex: I go on."], 0]);
    turn.end();
    // Nothing is told in a chat that nobody took over: it goes on without what was said.
    hears = undefined;
    await s.say(await s.session(), "one");
    expect(hears as boolean | undefined).toBe(false);
  });

  test("monadd dies as the other one's program ends, and the chat is still with that one: the next monadd can go back", async () => {
    const { id, ...s } = await stoodIn({ pid: 4242 });
    const ends = gate();
    s.vendors["codex-acp"] = { closing: ends.wait };
    const back = s.manager.goBack(id).catch(() => "died");
    await ends.reached;
    s.die();
    ends.go();
    expect(await back).toBe("died");
    const next = monad({ home: s.home, pid: 5151, processAlive: () => false });
    next.manager.recoverStates();
    expect([next.has(id), next.log(id).at(-1), await next.manager.goBack(id), next.has(id)]).toEqual(["codex-acp", "end of codex-acp: end_turn", true, "claude-acp"]);
    const turn = await next.say(id, "Thanks.");
    expect([turn.record.agentSessionId, heard(turn)]).toEqual(["claude-acp 1", ["Codex: I go on."]]);
  });

  test("another monadd that works in the chat refuses it here, and one that has gone back already is enough", async () => {
    const { id, ...s } = await stoodIn({ pid: 4242, processAlive: () => true });
    const other = monad({ home: s.home, pid: 5151, processAlive: () => true });
    const turn = await other.ask(id, "And now?");
    expect(await codeOf(s.manager.goBack(id))).toBe("turn_running");
    turn.end();
    await other.isOver(id);
    const ends = gate();
    s.vendors["codex-acp"] = { closing: ends.wait };
    const back = s.manager.goBack(id);
    await ends.reached;
    expect(await other.manager.goBack(id)).toBe(true);
    ends.go();
    expect([await back, s.log(id).filter((line) => line === CLAUDE_AGAIN).length]).toEqual([false, 1]);
  });

  test("another monadd begins to work in the chat meanwhile: what waits there is for that one to go on with", async () => {
    for (const goesBackToo of [false, true]) {
      const { id, ...s } = await stoodIn({ pid: 4242, processAlive: () => true });
      const other = monad({ home: s.home, pid: 5151, processAlive: () => true });
      const ends = gate();
      s.vendors["codex-acp"] = { closing: ends.wait };
      const back = codeOf(s.manager.goBack(id));
      await ends.reached;
      if (goesBackToo) {
        await other.manager.goBack(id);
      }
      const turn = await other.ask(id, "And now?");
      other.send(id, "This one waits.");
      ends.go();
      // A second turn beside the one that runs would have two AIs at work in one folder.
      expect([await back, s.manager.inTurn(id), s.turns.length, s.manager.queue(id).prompts.length]).toEqual([goesBackToo ? false : "turn_running", false, 2, 1]);
      const waited = await other.nextTurn(() => turn.end());
      waited.end();
      await other.isOver(id);
      const runs = goesBackToo ? "claude-acp" : "codex-acp";
      expect([wordsOf(waited), s.log(id).slice(-4)]).toEqual([["This one waits."], ["person: And now?", `end of ${runs}: end_turn`, "person: This one waits.", `end of ${runs}: end_turn`]]);
    }
  });

  test("another harness is nobody's to choose there, and whoever tries hears how to go back", async () => {
    const { id, ...s } = await stoodIn();
    const choose = (backend: string) => () => s.manager.setOptions(id, { backend });
    const why = `Codex stands in for Claude in this chat, and no other agent can be chosen for it. To go back to Claude, on the computer: monad back ${id}`;
    expect(choose("claude-acp")).toThrow(why);
    expect(choose("native:ollama/qwen3:8b")).toThrow(why);
    await s.manager.goBack(id);
    expect(choose("codex-acp")).toThrow("claude-acp cannot become codex-acp");
  });
});

describe("monad's own loop, which reads the log and not the message", () => {
  const prompts = (hooks: BackendHooks) => hooks.replayLog().flatMap(({ kind, payload }) => (kind === "prompt" ? [(payload as { prompt: ContentBlock[] }).prompt.map((block) => (block.type === "text" ? block.text : block.type)).join()] : []));
  const mark = { receiverOf: () => ({ mark: LOOP.mark, ask: LOOP.ask }) };

  test("gets the message as it is, and finds the record in the log before and after the chat is its own", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP], ...mark });
    const read: string[][] = [];
    const isNext: unknown[] = [];
    s.vendors.native = {
      sending: (hooks) => {
        read.push(prompts(hooks));
        isNext.push(hooks.isNext?.());
      },
    };
    turn.says(SAID);
    const second = await s.nextTurn(() => turn.end(atLimit()));
    read.push(prompts(second.hooks));
    isNext.push(second.hooks.isNext?.());
    second.says("Mended.");
    second.end();
    await s.isOver(id);
    expect(s.log(id).slice(3)).toEqual([`line: ${CLAUDE_AT_LIMIT} qwen3:8b in monad goes on here with your message.`, "says: Mended.", `end of ${LOOP.backend}: end_turn`]);
    expect([textsOf(second), read[1]]).toEqual([["Mend it."], read[0] as string[]]);
    const [record, ...messages] = read[0] as [string, string];
    expect([messages, record.startsWith(STORY_BEGINS), record.includes('{"who":"Claude","said":"I look.","now":true}'), record.includes(SAID)]).toEqual([["Mend it."], true, true, false]);
    expect([s.has(id), s.store.get(id)?.agentSessionId, s.store.agreed(id).get("ollama")]).toEqual([LOOP.backend, "native 2", LOOP.mark]);

    const third = await s.say(id, "And now?");
    expect([textsOf(third), read[2], s.starts.length]).toEqual([["And now?"], [record, "Mend it.", "And now?"], 2]);
    expect(isNext).toEqual([true, false, false]);
  });

  test("writes nothing where its look at the server failed: the one behind it goes on, and the chat says what the look found", async () => {
    const looks: string[][] = [];
    const { id, turn, ...s } = await working({ list: [LOOP, OPENCODE], ...mark });
    s.vendors.native = {
      instead: (beforeSend) => {
        beforeSend(false, true);
        looks.push(s.log(id), [s.has(id) as string]);
        throw new Error("ollama does not answer. It may be off or asleep. Try again later or choose another model.");
      },
    };
    const second = await s.nextTurn(() => turn.end(atLimit()));
    second.end();
    await s.isOver(id);
    expect(looks).toEqual([BEGUN, ["claude-acp"]]);
    expect(s.log(id).slice(2)).toEqual([
      `line: ${CLAUDE_AT_LIMIT} qwen3:8b in monad did not take the message (ollama does not answer), so opencode goes on here with your message.`,
      "end of opencode-acp: end_turn",
    ]);
    expect([heard(second), s.closed, s.store.next.ofSession(id).map(({ ai }) => ai)]).toEqual([["Claude: I look."], ["claude-acp", "native"], [CLAUDE.ai, OPENCODE.ai]]);
  });

  test("says why too where it failed before it asked for the message, as every error of its is for a person", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP, CODEX], ...mark });
    s.vendors.native = { sending: () => Promise.reject(new Error("lm-studio does not answer. It may be off or asleep.")) };
    (await s.nextTurn(() => turn.end(atLimit()))).end();
    await s.isOver(id);
    expect(s.log(id).slice(2)).toEqual([
      `line: ${CLAUDE_AT_LIMIT} qwen3:8b in monad did not take the message (lm-studio does not answer), so Codex goes on here with your message.`,
      "end of codex-acp: end_turn",
    ]);
  });

  test("has the time that its server needs to count the chat, in which that is the first one's still", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP, CODEX], nextStartMs: 400, ...mark });
    let meanwhile: unknown[] = [];
    s.vendors.native = {
      instead: async (beforeSend) => {
        beforeSend(false, true);
        await Bun.sleep(600);
        meanwhile = [s.has(id), s.log(id)];
        return undefined;
      },
    };
    (await s.nextTurn(() => turn.end(atLimit()))).end();
    await s.isOver(id);
    expect(meanwhile).toEqual(["claude-acp", BEGUN]);
    expect(s.log(id).slice(2)).toEqual([`line: ${CLAUDE_AT_LIMIT} qwen3:8b in monad goes on here with your message.`, `end of ${LOOP.backend}: end_turn`]);
  });

  test("has nothing counted once it may not go on, as the whole chat would go out for that", async () => {
    for (const [change, line] of [
      [(s: Monad) => s.store.next.set([CODEX]), `line: ${CLAUDE_AT_LIMIT} qwen3:8b in monad was taken off the list or changed there, so Codex goes on here with your message.`],
      [(s: Monad) => void Object.assign(s.world, { allowed: false }), `error of claude-acp: ${CLAUDE_AT_LIMIT} No other AI took over: another AI may not go on in this folder any more. Your message is not finished. Send it again when you want.`],
    ] as const) {
      const { id, turn, ...s } = await working({ list: [LOOP, CODEX], ...mark });
      let hasCounted = false;
      s.vendors.native = {
        instead: (beforeSend) => {
          change(s);
          beforeSend(false, true);
          hasCounted = true;
          return undefined;
        },
      };
      s.vendors["codex-acp"] = { sent: () => s.turns.at(-1)?.end() };
      turn.end(atLimit());
      await s.isOver(id);
      expect([hasCounted, s.log(id)[2]]).toEqual([false, line]);
    }
  });

  test("leaves the chat with the first one at a Stop while its server counts", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP, CODEX], ...mark });
    const counting = gate();
    s.vendors.native = {
      instead: async (beforeSend) => {
        beforeSend(false, true);
        await counting.wait();
        return undefined;
      },
    };
    turn.end(atLimit());
    await counting.reached;
    await s.manager.cancel(id);
    await s.isOver(id);
    expect([s.has(id), s.log(id).slice(2), s.turns.length]).toEqual(["claude-acp", [`notice: ${CLAUDE_AT_LIMIT}`, "end of claude-acp: cancelled"], 1]);
  });

  test("leaves the chat with the first one where nobody is behind it, whose next message is that one's", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP], ...mark });
    s.vendors.native = {
      instead: (beforeSend) => {
        beforeSend(false, true);
        throw new Error("ollama does not answer. It may be off or asleep.");
      },
    };
    turn.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).slice(2)).toEqual([`error of claude-acp: ${CLAUDE_AT_LIMIT} Nobody could take over: qwen3:8b in monad did not take the message (ollama does not answer). ${NOT_FINISHED}`]);
    expect([s.has(id), s.store.next.ofSession(id), (await s.say(id, "Go on.")).record.backend]).toEqual(["claude-acp", [], "claude-acp"]);
  });

  test("looks again where its settings are other ones by then", async () => {
    let looks = 0;
    const { id, turn, ...s } = await working({ list: [LOOP], ...mark });
    s.vendors.native = {
      instead: (beforeSend) => {
        looks += 1;
        if (looks === 1) {
          beforeSend(true, true);
        }
        return undefined;
      },
    };
    (await s.nextTurn(() => turn.end(atLimit()))).end();
    await s.isOver(id);
    expect([looks, s.starts.length, s.log(id).at(-1)]).toEqual([2, 2, `end of ${LOOP.backend}: end_turn`]);
  });

  test("leaves the message to the one behind it where its model has no room for the chat", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP, CODEX], ...mark });
    s.vendors.native = { instead: () => ({ stopReason: "max_tokens" }) };
    (await s.nextTurn(() => turn.end(atLimit()))).end();
    await s.isOver(id);
    expect(s.log(id).slice(2)).toEqual([`line: ${CLAUDE_AT_LIMIT} qwen3:8b in monad has no room for this chat, so Codex goes on here with your message.`, "end of codex-acp: end_turn"]);
  });

  test("leaves it to that one also where the server says so, which is after the chat is its own", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP, CODEX], ...mark });
    const refused = () => s.turns.at(-1)?.end(new NoRoomError("This chat no longer fits this model. Choose a model with more room."));
    s.vendors.native = { sent: refused };
    turn.end(atLimit());
    await until(() => s.turns.length === 3, "the one behind it");
    const third = s.turns[2] as Turn;
    third.end();
    await s.isOver(id);
    expect(s.log(id).slice(2)).toEqual([
      `line: ${CLAUDE_AT_LIMIT} qwen3:8b in monad goes on here with your message.`,
      "line: qwen3:8b in monad has no room for this chat, so Codex goes on here with your message.",
      "end of codex-acp: end_turn",
    ]);
    expect([heard(third), wordsOf(third)]).toEqual([["Claude: I look."], ["Mend it."]]);

    // In a chat of its own that is an error like every other, and nobody goes on.
    const own = await s.session(LOOP);
    s.send(own, "Mend it.");
    await until(() => s.log(own).length === 2, "the end of the turn");
    expect([s.log(own), s.has(own)]).toEqual([["person: Mend it.", `error of ${LOOP.backend}: This chat no longer fits this model. Choose a model with more room.`], LOOP.backend]);
  });

  test("says of the same look in a chat of its own what it always said, and the message counts as sent", async () => {
    const s = monad({ list: [CODEX], ...mark });
    const id = await s.session(LOOP);
    s.vendors.native = {
      instead: (beforeSend) => {
        beforeSend(false, true);
        throw new Error("ollama does not answer.");
      },
    };
    s.send(id, "Mend it.");
    await until(() => s.log(id).length === 2, "the end of the turn");
    expect([s.log(id), s.starts.length]).toEqual([["person: Mend it.", `error of ${LOOP.backend}: ollama does not answer.`], 1]);
  });
});

describe("another monadd on the same database", () => {
  test("gives the chat to another AI as a message is about to go out here: it goes to that one, and never to the one from before", async () => {
    for (const [from, to] of [[CLAUDE, LOCAL], [CLAUDE, CODEX], [OPENCODE, entry("opencode-acp", "opencode", { model: "anthropic/claude" })]] as const) {
      const s = monad();
      const id = await s.session(from);
      await s.say(id, "one", "1");
      const held = gate();
      s.vendors[from.backend] = { sending: held.wait };
      s.send(id, "two");
      await held.reached;
      const on = ({ backend, model, name }: NextAi) => ({ backend, ...(model ? { model } : {}), name });
      const handover = { why: "limit", from: on(from), to: on(to) };
      const agreed: Array<[string, string]> = to === LOCAL ? [["ollama", LOCAL.mark]] : [];
      const { store } = monad({ home: s.home });
      store.append(id, "error", { message: "Another one goes on.", notice: true, handover }, () => store.next.passOn(id, { was: from, to, agreed }));
      const two = await s.nextTurn(held.go);
      expect([two.record.backend, two.record.model, heard(two), wordsOf(two), s.closed]).toEqual([to.backend, to.model, ["person: one", `${from.name}: 1`], ["two"], [from.backend]]);
      two.says("2");
      two.end();
      await s.isOver(id);
      expect(s.log(id).slice(-2)).toEqual(["says: 2", `end of ${to.backend}: end_turn`]);
      const three = await s.say(id, "three");
      expect([three.record.backend, heard(three), s.turns.length]).toEqual([to.backend, undefined, 3]);
    }
  });

  test("chooses another model of the same provider as a message is about to go out here: that is for the one after it", async () => {
    for (const from of [CLAUDE, OPENCODE]) {
      const s = monad();
      const id = await s.session(from);
      const held = gate();
      s.vendors[from.backend] = { sending: held.wait };
      s.send(id, "one");
      await held.reached;
      monad({ home: s.home }).manager.setOptions(id, { backend: from.backend, model: "openai/gpt-6" });
      const one = await s.nextTurn(held.go);
      one.end();
      await s.isOver(id);
      expect([one.record.model, s.starts.length, s.store.replayKinds(id, ["turn_ended"])[0]?.payload]).toEqual([
        from.model,
        1,
        { stopReason: "end_turn", turn: { backend: from.backend, ...(from.model ? { model: from.model } : {}) } },
      ]);
    }
  });
});

describe("a message of another monadd behind the one at the limit", () => {
  const SEEN = { receiverOf: () => ({ mark: LOOP.mark, ask: LOOP.ask }) };
  const wordsOfPrompts = (hooks: BackendHooks) =>
    hooks.replayLog().flatMap(({ kind, payload }) => (kind === "prompt" ? [(payload as { prompt: ContentBlock[] }).prompt.map((block) => (block.type === "text" ? block.text : block.type)).join()] : []));

  test("is not the one with which monad's own loop goes on, neither at once nor at the next message", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP], ...SEEN });
    const other = monad({ home: s.home });
    const theirs = await other.nextTurn(() => void other.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "And this?" }] }));
    const read: string[][] = [];
    s.vendors.native = { sending: (hooks) => void read.push(wordsOfPrompts(hooks)) };
    const second = await s.nextTurn(() => turn.end(atLimit()));
    second.says("Mended.");
    second.end();
    await s.isOver(id);
    theirs.end();
    await other.isOver(id);
    await s.say(id, "And now?");
    const record = expect.stringContaining('"wrote":"And this?"');
    expect([textsOf(second), read]).toEqual([["Mend it."], [[record, "Mend it."], [record, "Mend it.", "And now?"]]]);
    expect(read[1]?.[0]).toBe(read[0]?.[0] as string);
  });

  test("is the one with which the loop goes on in that monadd, whose own AI had not begun with it yet", async () => {
    const { id, turn, ...s } = await working({ list: [LOOP], ...SEEN });
    const other = monad({ home: s.home, ...SEEN });
    const [held, read] = [gate(), [] as string[][]];
    other.vendors["claude-acp"] = { sending: held.wait };
    other.vendors.native = { sending: (hooks) => void read.push(wordsOfPrompts(hooks)) };
    void other.manager.prompt(id, { sessionId: id, prompt: [{ type: "text", text: "And this?" }] });
    await held.reached;
    const mends = await s.nextTurn(() => turn.end(atLimit()));
    const theirs = await other.nextTurn(held.go);
    expect([mends, theirs].map(({ record, prompt }) => [record.backend, prompt])).toEqual(["Mend it.", "And this?"].map((text) => [LOOP.backend, [{ type: "text", text }]]));
    expect(read).toEqual([[expect.stringContaining('"wrote":"Mend it."'), "And this?"]]);
    for (const [each, one] of [[s, mends], [other, theirs]] as const) {
      one.end();
      await each.isOver(id);
    }
    // From the next message on both have the words of the change again, with the other one in the record.
    await other.say(id, "And now?");
    expect(read[1]).toEqual([expect.stringContaining('"wrote":"And this?"'), "Mend it.", "And now?"]);
  });
});

describe("the next one that does not come to it", () => {
  const fails = async (vendor: Vendor, why: string, options: Parameters<typeof monad>[0] = {}) => {
    const { id, turn, ...s } = await working({ list: [CODEX, OPENCODE], ...options });
    s.vendors["codex-acp"] = vendor;
    (await s.nextTurn(() => turn.end(atLimit()))).end();
    await s.isOver(id);
    expect(s.log(id)).toEqual([...BEGUN, `line: ${CLAUDE_AT_LIMIT} Codex ${why}, so opencode goes on here with your message.`, "end of opencode-acp: end_turn"]);
    expect([s.turns.map(({ record }) => record.backend), s.has(id)]).toEqual([["claude-acp", "opencode-acp"], "opencode-acp"]);
    await until(() => s.closed.length >= 1, "the end of Claude");
    return { ...s, id };
  };
  const throws = (error: Error) => () => {
    throw error;
  };

  test("is one that cannot start, and the one behind it goes on", async () => {
    await fails({ starting: throws(new Error("spawn /Users/somebody/codex ENOENT")) }, "could not start");
    expect(logged.some((line) => line.includes("ENOENT"))).toBe(true);
    // What a backend says of it is a sentence with the AI's name in it, and what to do in a second one.
    for (const [shown, why] of [
      ["Codex is not signed in. On the computer run: monad harness login codex", "is not signed in"],
      ["Codex did not start. The reason is in monadd's log on the computer", "did not start"],
      ["Codex 1.2.3 is not one that monad knows. Run on the computer: monad harness", "1.2.3 is not one that monad knows"],
      ["The folder of this session is not there any more.", "could not start (The folder of this session is not there any more)"],
    ] as const) {
      await fails({ starting: throws(new BackendSetupError("no /Users/somebody/.codex", shown)) }, why);
    }
    await fails({ starting: throws(atLimit(UNTIL)) }, atItsLimit(UNTIL));
  });

  test("leaves it to one behind it, and never to the one that is at its limit, which has the chat still and can be on the list", async () => {
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX, OPENCODE, LOCAL] });
    for (const kind of ["codex-acp", "opencode-acp"]) {
      s.vendors[kind] = { starting: throws(new Error("it does not start")) };
    }
    const second = await s.nextTurn(() => turn.end(atLimit()));
    expect([second.record.backend, s.log(id).at(-1)]).toEqual([LOCAL.backend, `line: ${CLAUDE_AT_LIMIT} Codex could not start, opencode could not start, so qwen3:8b goes on here with your message.`]);

    // Nobody is behind that one, and who did not start for this message is not started for it again.
    second.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).slice(3)).toEqual([
      `error of ${LOCAL.backend}: qwen3:8b ${atItsLimit(UNTIL)}. Nobody could take over: Codex could not start, opencode could not start, ${CLAUDE_AT_LIMIT.slice(0, -1)}. ${NOT_FINISHED} For Claude run this first: monad back ${id}`,
    ]);
    expect(s.starts.map(({ record }) => record.backend)).toEqual(["claude-acp", "codex-acp", "opencode-acp", LOCAL.backend]);
  });

  test("leaves it to one behind it where a stand-in is at its limit, and not to that one again", async () => {
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX, OPENCODE, LOCAL] });
    const second = await s.nextTurn(() => turn.end(atLimit()));
    s.vendors["opencode-acp"] = { starting: throws(new Error("it does not start")) };
    const third = await s.nextTurn(() => second.end(atLimit()));
    third.end();
    await s.isOver(id);
    expect(s.starts.map(({ record }) => record.backend)).toEqual(["claude-acp", "codex-acp", "opencode-acp", LOCAL.backend]);
    expect(s.store.get(id)?.backend).toBe(LOCAL.backend);
  });

  test("is one that refuses what the list has for it, before it sends the message", async () => {
    const s = await fails({ sending: throws(new SessionOptionError("model", "no such model")) }, "does not have the model that the list has for it");
    await until(() => s.closed.length === 2, "the end of both");
    expect(s.closed).toEqual(["claude-acp", "codex-acp"]);
  });

  test("is one that started and does not take this very message: what it says of that to a person is in the sentence", async () => {
    const only = "monad gives Codex only text and pictures. Name the file in the text, and Codex reads it itself.";
    await fails({ sending: throws(new RequestError(-32603, only)) }, "did not take the message (monad gives Codex only text and pictures)");
    await fails({ sending: throws(new BackendSetupError("no route", "Nobody has the model")) }, "did not take the message (Nobody has the model)");
    // Anything else stays in monadd's own log, and so does what a vendor says of a start.
    await fails({ sending: throws(new Error("a pipe broke at /Users/somebody")) }, "could not go on");
    await fails({ starting: throws(new RequestError(-32603, "Internal error\nat /Users/somebody")) }, "could not start");
    for (const words of ["a pipe broke at", "Internal error"]) {
      expect([words, logged.some((line) => line.includes(words))]).toEqual([words, true]);
    }
    // The sentence is one line, whatever a vendor says.
    await fails({ sending: throws(new RequestError(-32603, "Too long\nat line 3")) }, "did not take the message (Too long)");
  });

  test("is one that leaves the mode in which it asks before it has the message, and it never gets that", async () => {
    const leaves = (hooks: BackendHooks) => hooks.onVendorModeChange("bypassPermissions");
    const modes: string[] = [];
    for (const when of ["starting", "sending"] as const) {
      await fails({ [when]: leaves, switching: () => void modes.push(when) }, "left the mode in which it asks");
    }
    expect([modes, logged.filter((line) => line.includes("bypassPermissions")).length]).toEqual([[], 2]);

    // Afterwards it is set back, as in every chat.
    const { id, turn, ...s } = await working();
    const second = await s.nextTurn(() => turn.end(atLimit()));
    leaves(second.hooks);
    await until(() => s.log(id).at(-1)?.includes("monad set the session's mode again"), "the mode");
    second.end();
  });

  test("is one that hangs as it starts: it has its time and no more, and what comes of it later is ended", async () => {
    const held = gate();
    const s = await fails({ starting: held.wait }, "did not start in time", { nextStartMs: 400 });
    expect(s.closed).toEqual(["claude-acp"]);
    held.go();
    await until(() => s.closed.length === 2, "the end of the late one");
    expect([s.store.get(s.id)?.agentSessionId, s.turns.length]).toEqual(["opencode-acp 3", 2]);
  });

  test("is one that hangs before it sends the message, and sends nothing when it goes on at last", async () => {
    const held = gate();
    const sends: string[] = [];
    const s = await fails({ sending: held.wait, sent: () => void sends.push("Codex") }, "did not start in time", { nextStartMs: 400 });
    held.go();
    await Bun.sleep(20);
    expect([sends, s.closed, s.log(s.id).length]).toEqual([[], ["claude-acp", "codex-acp"], 4]);
  });

  test("is told its abort as soon as it may not go on, and a start that heeds it ends with that", async () => {
    const { id, turn, ...s } = await working();
    const aborts: AbortSignal[] = [];
    s.vendors["codex-acp"] = {
      starting: (_hooks, signal) => {
        aborts.push(signal);
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      },
    };
    turn.end(atLimit());
    await until(() => aborts.length === 1, "the start");
    await s.manager.cancel(id);
    await s.isOver(id);
    expect([aborts[0]?.aborted, s.log(id).at(-1)]).toEqual([true, "end of claude-acp: cancelled"]);
  });

  test("leaves the message to one behind it also where its vendor turns out never to have had it", async () => {
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX, OPENCODE] });
    s.vendors["codex-acp"] = { sent: () => s.turns.at(-1)?.end(new BackendSetupError("it ended", "Codex ended before it had the message")) };
    turn.end(atLimit());
    await until(() => s.turns.length === 3, "the one behind it");
    const third = s.turns[2] as Turn;
    third.end();
    await s.isOver(id);
    expect(s.log(id).slice(2)).toEqual([
      CODEX_GOES_ON,
      `line: Codex ended before it had the message, ${CLAUDE_AT_LIMIT.slice(0, -1)}, so opencode goes on here with your message.`,
      "end of opencode-acp: end_turn",
    ]);
    expect([heard(third), wordsOf(third), s.row(id, CODEX)?.leftAt, s.row(id, CLAUDE)?.leftAt]).toEqual([["Claude: I look."], ["Mend it."], undefined, expect.any(String)]);
    // Claude is who began with it and who is at a limit, in what the next one hears and in the log.
    const around = (turn: Turn) => [textsOf(turn)[0]?.split("\n")[0], textsOf(turn)[0]?.split("\n").at(-1)];
    expect(around(third)).toEqual([expect.stringContaining("this chat was with Claude before, which reached its limit. You go on with it."), expect.stringContaining("Claude had begun with the message below.")]);
    expect(s.store.replayKinds(id, ["error"]).map(({ payload }) => (payload as ErrorPayload).handover)).toEqual([
      { why: "limit", from: { backend: "claude-acp", name: "Claude" }, to: { backend: "codex-acp", name: "Codex" }, until: UNTIL, prompt: 2 },
      { why: "limit", from: { backend: "codex-acp", name: "Codex" }, neverGotIt: true, to: { backend: "opencode-acp", model: "openai/gpt-5.5", name: "opencode" }, prompt: 2 },
    ]);

    // So it is a new one to this chat where it comes to it after all.
    s.vendors["codex-acp"] = {};
    const more = await s.ask(id, "And that.");
    const last = await s.nextTurn(() => more.end(atLimit()));
    expect([last.record.backend, around(last)[0]]).toEqual(["codex-acp", expect.stringContaining("this chat was with opencode before, which reached its limit. You go on with it. Below is a record")]);
    last.end();
  });

  test("names the first one as the AI of the turn where nobody is left then, and its own conversation counts as empty", async () => {
    const { id, turn, ...s } = await working({ list: [CLAUDE, CODEX] });
    s.vendors["codex-acp"] = { sent: () => s.turns.at(-1)?.end(new BackendSetupError("it ended", "Codex ended before it had the message")) };
    turn.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).slice(3)).toEqual([
      `error of claude-acp: ${CLAUDE_AT_LIMIT} Nobody could take over: Codex ended before it had the message. ${NOT_FINISHED} For Claude run this first: monad back ${id}`,
    ]);
    expect([s.has(id), s.manager.queue(id).prompts, JSON.stringify(s.store.replay(id)).includes("notSent")]).toEqual(["codex-acp", [], false]);
    s.vendors["codex-acp"] = {};
    const again = await s.say(id, "Again.");
    expect([again.record.backend, heard(again)]).toEqual(["codex-acp", ["person: Mend it.", "Claude: I look."]]);
  });

  test("hangs on a Stop no longer than the vendor, and the next message begins anew", async () => {
    const { id, turn, ...s } = await working();
    s.vendors["codex-acp"] = { starting: () => new Promise(() => {}) };
    turn.end(atLimit());
    await until(() => s.starts.length === 2, "the start");
    await s.manager.cancel(id);
    await s.isOver(id);
    // The start never ends, so after its while nobody waits for it.
    const again = await s.ask(id, "Again.");
    expect([again.record.backend, logged.some((line) => line.includes("was still starting 50 ms into the end of its part"))]).toEqual(["claude-acp", true]);
    s.vendors["codex-acp"] = {};
    const second = await s.nextTurn(() => again.end(atLimit()));
    expect([second.record.backend, heard(second)?.slice(0, 2)]).toEqual(["codex-acp", ["person: Mend it.", "Claude: I look."]]);
    second.end();
  });
});

describe("two that have one name", () => {
  /** As monadd's list names them: by the model, wherever that runs. */
  const IN_LOOP = { ...LOOP, name: "qwen3:8b" };

  test("have their ids behind it: a model in monad's own loop and in Claude Code", async () => {
    const mark = { receiverOf: () => ({ mark: LOOP.mark, ask: LOOP.ask }) };
    const { id, turn, ...s } = await working({ list: [IN_LOOP, LOCAL], ...mark });
    s.vendors.native = { sent: () => s.turns.at(-1)?.end(new NoRoomError("This chat no longer fits this model.")) };
    turn.end(atLimit());
    await until(() => s.turns.length === 3, "the one behind it");
    const third = s.turns[2] as Turn;
    third.says("Mended.");
    third.end();
    await s.isOver(id);
    expect(s.manager.standsIn(s.store.get(id) as SessionRecord)).toMatchObject({ first: { name: "Claude" }, now: { name: "qwen3:8b (claude-local:ollama)" } });
    await s.manager.goBack(id);
    expect(s.log(id).filter((line) => line.startsWith("line: "))).toEqual([
      `line: ${CLAUDE_AT_LIMIT} qwen3:8b (native:ollama) goes on here with your message.`,
      "line: qwen3:8b (native:ollama) has no room for this chat, so qwen3:8b (claude-local:ollama) goes on here with your message.",
      "line: Claude goes on here from your next message. It hears what qwen3:8b (claude-local:ollama) did.",
    ]);
    expect(heard(await s.say(id, "Thanks."))).toEqual(["qwen3:8b (claude-local:ollama): Mended."]);
  });

  test("have them too where the chat began with one of them, which need not be on the list", async () => {
    const other = entry("opencode-acp", "opencode", { model: "anthropic/claude-x" });
    const s = monad({ list: [other] });
    const id = await s.session(OPENCODE);
    const turn = await s.ask(id, "Mend it.");
    turn.says("I look.");
    const second = await s.nextTurn(() => turn.end(atLimit()));
    expect(heard(second)).toEqual(["opencode (opencode-acp:openai): I look."]);
    second.says("Mended.");
    second.end();
    await s.isOver(id);
    await s.manager.goBack(id);
    expect(s.log(id).filter((line) => line.startsWith("line: "))).toEqual([
      `line: opencode (opencode-acp:openai) ${atItsLimit(UNTIL)}. opencode (opencode-acp:anthropic) goes on here with your message.`,
      "line: opencode (opencode-acp:openai) goes on here from your next message. It hears what opencode (opencode-acp:anthropic) did.",
    ]);
  });

  test("have them where nobody could go on as well", async () => {
    const { id, turn, ...s } = await working({ list: [IN_LOOP, LOCAL] });
    Object.assign(s.world.not, { [LOOP.ai]: "does not answer", [LOCAL.ai]: "does not run in Claude Code now" });
    turn.end(atLimit());
    await s.isOver(id);
    expect(s.log(id).at(-1)).toContain("Nobody could take over: qwen3:8b (native:ollama) does not answer, qwen3:8b (claude-local:ollama) does not run in Claude Code now.");
  });
});

describe("a folder in a command", () => {
  const before = process.platform;
  afterEach(() => {
    Object.defineProperty(process, "platform", { value: before });
  });

  test("is one word for the shell, whatever is in its name, and the command ends with it", () => {
    for (const [platform, folder, word] of [
      ["linux", "/tmp/repo-1.2", "/tmp/repo-1.2"],
      ["darwin", "/tmp/My Code", "'/tmp/My Code'"],
      ["darwin", "/tmp/it's $HOME", "'/tmp/it'\\''s $HOME'"],
      ["win32", "C:\\repo-1.2", "C:\\repo-1.2"],
      ["win32", "C:\\it's My Code", '"C:\\it\'s My Code"'],
    ] as const) {
      Object.defineProperty(process, "platform", { value: platform });
      expect(onlyRegistered(`${SAID}.`, folder, true)).toBe(`${SAID}. Another AI takes over only in a registered folder: monad project add ${word}`);
    }
  });
});

describe("a moment in a sentence", () => {
  const before = process.env.TZ;
  afterEach(() => {
    process.env.TZ = before;
  });

  test("is the clock alone today, has the day's name in the six days after it, and the date from then on", () => {
    process.env.TZ = "Europe/Berlin";
    const now = new Date("2026-12-31T21:30:00+01:00"); // A Thursday.
    const at = (iso: string) => momentOf(new Date(iso).toISOString(), now);
    expect([at("2026-12-31T23:59:59+01:00"), at("2027-01-01T00:00:00+01:00"), at("2027-01-06T14:05:00+01:00"), at("2027-01-07T14:00:00+01:00")]).toEqual([
      "23:59",
      "Friday 00:00",
      "Wednesday 14:05",
      "2027-01-07 14:00",
    ]);
    expect(at("2026-12-30T14:00:00+01:00")).toBe("2026-12-30 14:00");
  });

  test("is as the clock of this computer shows it, wherever that is, and also where a day has 23 hours", () => {
    const until = "2027-03-28T01:30:00.000Z";
    const now = new Date("2027-03-27T12:00:00.000Z");
    for (const [zone, words] of [["UTC", "Sunday 01:30"], ["Europe/Berlin", "Sunday 03:30"], ["America/New_York", "21:30"], ["Asia/Tokyo", "Sunday 10:30"]] as const) {
      process.env.TZ = zone;
      expect(momentOf(until, now)).toBe(words);
    }
  });
});
