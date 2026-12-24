import { expect, test } from "bun:test";
import { withoutIgnorable } from "../src/index";

const IGNORABLE = Array.from({ length: 0x110000 }, (_, code) => code)
  .filter((code) => (code < 0xd800 || code > 0xdfff) && /^\p{Default_Ignorable_Code_Point}$/u.test(String.fromCodePoint(code)))
  .map((code) => String.fromCodePoint(code));

test("nothing that shows nothing stays, whatever stands before it", () => {
  expect(IGNORABLE.length).toBeGreaterThan(4_000);
  // Bun 1.3.14 took one behind a letter from U+F800 to U+FBFF, as the ligature fi is, for the half of a pair.
  for (const before of ["a", "\u00e9", "\uf800", "\ufb01", "\ufbff", "\u{1f600}"]) {
    expect(IGNORABLE.filter((char) => withoutIgnorable(`${before}${char}b`) !== `${before}b`)).toEqual([]);
  }
  expect(withoutIgnorable(IGNORABLE.join(""))).toBe("");
});

test("everything else stays as it is", () => {
  for (const text of ["", "packages/a b.ts", "stra\u00dfe", "e\u0301", "\ufb01", "\u{1f600}", "\ud800"]) {
    expect(withoutIgnorable(text)).toBe(text);
  }
});
