import { expect, test } from "bun:test";
import { isWellFormed, MixedTurnRequestSchema, readableParts } from "../src/index.ts";

/** The letters that an expression with `u` finds in a text, as Bun runs one that it has compiled. */
const seen = (text: string): string[] => text.match(/./gsu) ?? [];

const BEFORE = ["a", "\u00e9", "\ud800", "\udbff", "\udc00", "\udfff", "\ue000", "\uf7ff", "\uf800", "\ufb01", "\ufbff", "\u{1f600}"];
const AFTER = ["b", "\ud800", "\udc00", "\udfff", "\ufbff", "\ufc00", "\ufe0f", "\ufeff", "\uffa0", "\uffff", "\u{1f600}", "\u{e0061}"];

test("in each part an expression finds every letter, and joined they are the text", () => {
  for (const before of BEFORE) {
    for (const after of AFTER) {
      for (const text of [before + after, `x${before}${after}y`, before + before + after + after]) {
        const parts = readableParts(text);
        expect(parts.join("")).toBe(text);
        expect(parts.flatMap(seen)).toEqual(Array.from(text));
      }
    }
  }
  expect(readableParts("")).toEqual([""]);
});

test("half a letter is found wherever it stands", () => {
  for (const half of ["\ud800", "\udbff", "\udc00", "\udfff"]) {
    for (const text of [half, `a${half}`, `${half}\ufe0f`, `\ufb01${half}`, `${half}${"b".repeat(9)}`]) {
      expect([text, isWellFormed(text)]).toEqual([text, false]);
    }
  }
  for (const text of ["", "a", "\u{1f600}", "\ufb01\ufe0f", "\uf800\uffff"]) {
    expect(isWellFormed(text)).toBe(true);
  }
});

test("a mixed turn takes no half letter", () => {
  const turn = (text: string) => MixedTurnRequestSchema.safeParse({ destination: "local", role: "review", text }).success;
  expect(["ok", "\ufb01\ufe0f", "\u{1f600}", "\ud800", "a\ud800\ufe0f", "\udc00b"].map(turn)).toEqual([true, true, true, false, false, false]);
});
