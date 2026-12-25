import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AnswerReceiptSchema,
  AnswerSchema,
  MACHINE_STREAM_QUESTION,
  MACHINE_STREAM_QUESTION_SETTLED,
  PROMPT_TEXT_MAX_BYTES,
  QuestionCardSchema,
  QuestionChangeSchema,
  QuestionChoiceSchema,
  QuestionKeySchema,
  QuestionListSchema,
  QuestionSchema,
  QuestionSettledNewsSchema,
} from "../src/index.ts";

/**
 * The bodies of milestone 4 against the phone's own types, read from its source: a field that monadd sends and the
 * phone does not know would make a card one that it cannot show whole, and one that it needs must always be there.
 */

const SHAPES = readFileSync(new URL("../../../ios/MonadKit/Sources/MonadKit/API/Shapes.swift", import.meta.url), "utf8");

/** The stored fields of a Swift struct in Shapes.swift: true when one is not optional. */
function swiftFields(name: string): Record<string, boolean> {
  const from = SHAPES.indexOf(`struct ${name}: `);
  expect({ name, found: from >= 0 }).toEqual({ name, found: true });
  const indent = " ".repeat(from - SHAPES.lastIndexOf("\n", from) - 1 - "public ".length);
  const body = SHAPES.slice(from, SHAPES.indexOf(`\n${indent}}`, from));
  const field = new RegExp(`^${indent}    public var (\\w+): (.+)$`, "gm");
  // A computed one goes on with a brace.
  return Object.fromEntries([...body.matchAll(field)].filter(([, , type]) => !type?.includes("{")).map(([, key, type]) => [key, !type?.trim().endsWith("?")]));
}

/** The fields of a zod object: true when one is always there and never null. */
function zodFields(schema: { shape: Record<string, { safeParse(value: unknown): { success: boolean } }> }): Record<string, boolean> {
  return Object.fromEntries(Object.entries(schema.shape).map(([key, field]) => [key, !field.safeParse(undefined).success && !field.safeParse(null).success]));
}

describe("the shapes of milestone 4, as the phone reads and sends them", () => {
  test("have the phone's names, and all that it needs", () => {
    // What monadd always sends may be optional on the phone, never the other way round. Its next version reads one field more, and
    // until its code is here only monadd has it.
    const next = new Set(["noEndsAnswer"]);
    for (const [name, schema] of [
      ["Question", QuestionSchema],
      ["QuestionCard", QuestionCardSchema],
      ["Choice", QuestionChoiceSchema],
      ["AnswerReceipt", AnswerReceiptSchema],
    ] as const) {
      const swift = swiftFields(name);
      const ours = zodFields(schema as never);
      const here = (fields: object) => Object.keys(fields).filter((key) => !next.has(key));
      expect({ name, fields: here(ours).sort() }).toEqual({ name, fields: here(swift).sort() });
      for (const [key, needed] of Object.entries(swift)) {
        expect({ name, key, ok: !needed || ours[key] }).toEqual({ name, key, ok: true });
      }
    }
    expect(Object.keys(swiftFields("Answer")).sort()).toEqual(Object.keys(AnswerSchema.shape).sort());
    // The fields of a change that a card may have (QuestionCard.isKnown).
    // The phone knows "whole", which monadd does not send. "part" its next version reads, like the field above.
    const read = /only: \[("path"[^\]]*)\]/.exec(SHAPES)?.[1]?.match(/\w+/g) ?? [];
    expect(read.filter((key) => key !== "part").sort()).toEqual([...Object.keys(QuestionChangeSchema.shape).filter((key) => key !== "part"), "whole"].sort());
    expect(SHAPES).toContain(`case "${MACHINE_STREAM_QUESTION}": self = .question(`);
    expect(SHAPES).toContain(`case "${MACHINE_STREAM_QUESTION_SETTLED}":`);
    expect(SHAPES).toContain("struct Settled: Decodable { var key: String; var by: String? }");
    expect(Object.keys(QuestionSettledNewsSchema.shape)).toEqual(["key", "by"]);
    expect(Object.keys(QuestionListSchema.shape)).toEqual(["questions"]);
  });

  test("what a card says with a field that is only ever true is true or not there", () => {
    const change = { path: "/a", old: "", new: "x\n" };
    const card = { title: "t", folder: "/", choices: [], changes: [{ ...change, part: true }], noEndsAnswer: true };
    expect(QuestionCardSchema.parse(card)).toEqual(card as never);
    for (const wrong of [false, null, 1]) {
      expect(QuestionCardSchema.safeParse({ ...card, noEndsAnswer: wrong }).success).toBe(false);
      expect(QuestionCardSchema.safeParse({ ...card, changes: [{ ...change, part: wrong }] }).success).toBe(false);
    }
  });

  test("an answer: a choice, the card's hash, and words of a message's size", () => {
    const answer = { choiceId: "y", cardSha256: "a".repeat(64) };
    expect(AnswerSchema.parse(answer)).toEqual(answer);
    expect(AnswerSchema.parse({ ...answer, note: null }).note).toBeNull();
    expect(AnswerSchema.safeParse({ ...answer, note: "x".repeat(PROMPT_TEXT_MAX_BYTES) }).success).toBe(true);
    for (const wrong of [{ note: "" }, { note: "é".repeat(PROMPT_TEXT_MAX_BYTES / 2 + 1) }, { cardSha256: "A".repeat(64) }, { cardSha256: "a" }, { kind: "allow_once" }, { always: true }]) {
      expect(AnswerSchema.safeParse({ ...answer, ...wrong }).success).toBe(false);
    }
  });

  test("a key is a UUID in lower case, which a path carries as it is", () => {
    const key = crypto.randomUUID();
    expect(QuestionKeySchema.safeParse(key).success).toBe(true);
    for (const wrong of [key.toUpperCase(), key.slice(1), `${key}/`, "", "monad-pending-1"]) {
      expect(QuestionKeySchema.safeParse(wrong).success).toBe(false);
    }
  });
});
