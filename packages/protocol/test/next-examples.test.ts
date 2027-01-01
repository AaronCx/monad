import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  APP_CAPABILITIES,
  AppErrorSchema,
  AppEventSchema,
  CUT_OFF_META_KEY,
  EmptyBodySchema,
  ErrorPayloadSchema,
  NextListSchema,
  PermissionsChangedPayloadSchema,
  PutPhonesNextRequestSchema,
  ReachedLimitSchema,
  SessionSummarySchema,
  TurnEndedPayloadSchema,
} from "../src/index.ts";
import * as before from "./fixtures/app-builds-7-and-8.ts";

/** next-examples.json as both sides write it. What a monadd answers and logs: apps/daemon/test/app-next.test.ts. */
const examples = JSON.parse(readFileSync(new URL("../src/next-examples.json", import.meta.url), "utf8"));

interface Logged {
  seq: number;
  kind: string;
  payload: Record<string, unknown>;
}
const log: Logged[] = examples.log;
const handovers = log.filter(({ payload }) => payload.handover !== undefined);
/** Three turns of three other chats, by why nobody went on. */
const turnsAtLimit: Record<string, Logged[]> = examples.turnsAtLimit;

test("every request and answer has its shape, and the capability is one that a machine names, beside the one before it", () => {
  const seen = new Set<string>();
  for (const { name, method, target, signed, body, status, answer } of examples.requests) {
    const isList = target === "/app/v1/next";
    expect([name, signed, method === "GET" ? body : (isList ? PutPhonesNextRequestSchema : EmptyBodySchema).parse(body)]).toEqual([name, false, body]);
    const shape = status === 200 ? (isList ? NextListSchema : SessionSummarySchema) : AppErrorSchema;
    expect<unknown>({ name, answer: shape.parse(answer) }).toEqual({ name, answer });
    seen.add(status === 200 ? "200" : `${status} ${answer.error.code}`);
  }
  expect([...seen].sort()).toEqual(["200", "400 invalid_request", "403 not_writable", "404 not_found", "409 session_closed", "409 turn_running"]);
  expect([examples.capability, APP_CAPABILITIES.filter((each) => each.startsWith("next-"))]).toEqual(["next-v2", ["next-v1", "next-v2"]]);
});

test("a change that says which list the phone had shown is taken where that is the list still, and refused by a sentence of its own where not", () => {
  const withWas = examples.requests.filter(({ body }: { body?: { was?: string[] } }) => body?.was !== undefined);
  expect(withWas.map(({ status }: { status: number }) => status)).toEqual([200, 400]);
  const refusals = examples.requests.filter(({ answer }: { answer: { error?: { code: string } } }) => answer.error?.code === "invalid_request");
  const sentences = refusals.map(({ answer }: { answer: { error: { message: string } } }) => answer.error.message);
  expect(sentences.filter((sentence: string) => sentence === withWas[1].answer.error.message)).toHaveLength(1);
});

test("nothing of it is the computer's alone: what was written down beside the agreement, the other AIs, the file", () => {
  const [{ answer }] = examples.requests;
  const { entries } = NextListSchema.parse(answer);
  for (const more of [{ mark: "company" }, { agreedAt: "2027-01-05T12:00:00.000Z" }]) {
    expect([more, NextListSchema.safeParse({ entries: entries.map((entry) => ({ ...entry, ...more })) }).success]).toEqual([more, false]);
  }
  for (const more of [{ offers: [] }, { database: "/Users/somebody/.monad/monad.db" }, { claudeDetail: "settings.json" }]) {
    expect([more, NextListSchema.safeParse({ entries, ...more }).success]).toEqual([more, false]);
  }
});

describe("the log of a takeover and of a return", () => {
  const PAYLOADS: Record<string, { parse: (payload: unknown) => unknown }> = {
    error: ErrorPayloadSchema,
    turn_ended: TurnEndedPayloadSchema,
    permissions_changed: PermissionsChangedPayloadSchema,
  };

  test("has both, each in one line with who had the chat and who has it", () => {
    for (const event of log) {
      expect<unknown>(AppEventSchema.parse(event)).toEqual(event);
      expect(PAYLOADS[event.kind]?.parse(event.payload) ?? event.payload).toEqual(event.payload);
    }
    const names = handovers.map(({ payload }) => ErrorPayloadSchema.parse(payload).handover).map((handover) => [handover?.why, handover?.from.name, handover?.to.name]);
    expect(names).toEqual([["limit", "Claude", "Codex"], ["back", "Codex", "Claude"]]);
    // The message that goes to the next one is named by its number. At a return none goes out.
    const message = log.find(({ kind }) => kind === "prompt")?.seq;
    expect(handovers.map(({ payload }) => ErrorPayloadSchema.parse(payload).handover?.prompt)).toEqual([message, undefined]);
    expect(log.filter(({ kind, payload }) => kind === "update" && JSON.stringify(payload).includes(CUT_OFF_META_KEY))).toHaveLength(1);
  });

  test("is read by builds 7 and 8 of the app, to which each of the two lines is an ordinary notice", () => {
    const THEN: typeof PAYLOADS = {
      error: before.ErrorPayloadSchema,
      turn_ended: before.TurnEndedPayloadSchema,
      permissions_changed: before.PermissionsChangedPayloadSchema,
    };
    for (const event of log) {
      // No kind that they do not know, and nothing that they would leave out.
      expect(before.EventKindSchema.options).toContain(event.kind as never);
      expect<unknown>(before.AppEventSchema.parse(event)).toEqual(event);
      expect(THEN[event.kind]?.parse(event.payload) ?? event.payload).toEqual(event.payload);
    }
    for (const { kind, payload } of handovers) {
      // `notice` alone keeps them from taking it for the end of the turn. With any of these words it would be something else to them: the
      // end of a turn, a message that waits, a refused model, a mode.
      expect([kind, payload.notice, Object.keys(payload).sort()]).toEqual(["error", true, ["handover", "message", "notice"]]);
    }
    expect(handovers.map(({ payload }) => payload.message)).toEqual([
      "Claude is at its limit until Thursday 14:00. Codex goes on here with your message.",
      "Claude goes on here from your next message. It hears what Codex did.",
    ]);
  });

  test("says to them why it asks again by a word that they do not know, beside the sentence that they show", () => {
    const changes = log.filter(({ kind }) => kind === "permissions_changed").map(({ payload }) => payload);
    expect(changes.map(({ to, reason, message }) => [to, before.PermissionsReasonSchema.safeParse(reason).success, message]).at(-1)).toEqual([
      ...["ask", false],
      "Another AI goes on here. This session asks again.",
    ]);
  });

  test("keeps the answer whole for them: no end of a turn between the message and the answer of the one that went on", () => {
    const kinds = log.map(({ kind }) => kind);
    const [message, answer] = [kinds.indexOf("prompt"), kinds.indexOf("turn_ended")];
    const between = log.slice(message + 1, answer);
    expect(between.filter(({ kind, payload }) => kind === "error" && payload.notice !== true)).toEqual([]);
    expect(between.map(({ kind }) => kind)).toEqual(["update", "update", "update", "update", "permissions_changed", "error", "update"]);
  });
});

describe("a turn that ends at a limit where nobody goes on", () => {
  test("is there for each of the three reasons, and its last event says which, beside a sentence", () => {
    expect(Object.keys(turnsAtLimit)).toEqual(ReachedLimitSchema.shape.next.options);
    for (const [next, events] of Object.entries(turnsAtLimit)) {
      for (const event of events) {
        expect<unknown>(AppEventSchema.parse(event)).toEqual(event);
      }
      expect([next, events.map(({ kind }) => kind)]).toEqual([next, ["prompt", "update", "error"]]);
      const { payload } = events.at(-1) as Logged;
      expect<unknown>(ErrorPayloadSchema.parse(payload)).toEqual(payload);
      expect([payload.limit, payload.turn]).toEqual([{ name: "Claude", until: "2027-01-07T13:00:00.000Z", next }, { backend: "claude-acp", model: "opus" }]);
    }
  });

  test("is to builds 7 and 8 of the app an error as before, with the same words", () => {
    for (const [next, events] of Object.entries(turnsAtLimit)) {
      for (const event of events) {
        expect(before.EventKindSchema.options).toContain(event.kind as never);
        expect<unknown>(before.AppEventSchema.parse(event)).toEqual(event);
      }
      const { limit, ...rest } = before.ErrorPayloadSchema.parse(events.at(-1)?.payload);
      // With `notice` they would not take it for the end of the turn, and with `notSent` or `heldFor` they would say something of the message.
      expect([next, limit !== undefined, Object.keys(rest).sort()]).toEqual([next, true, ["message", "turn"]]);
    }
    const SAID = "You've hit your session limit";
    const nobody = "Claude is at its limit until Thursday 14:00. Nobody could take over: qwen3:8b does not answer. Your message is not finished. Send it again when one of them works.";
    expect(Object.values(turnsAtLimit).map((events) => events.at(-1)?.payload.message)).toEqual([SAID, nobody, SAID]);
  });

  test("is in none of the log's events: there somebody went on", () => {
    expect(log.filter(({ payload }) => payload.limit !== undefined)).toEqual([]);
  });
});
