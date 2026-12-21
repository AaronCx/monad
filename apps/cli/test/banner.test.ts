import { expect, test } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { writeRunBanner } from "../src/banner.ts";
import { allowsColor } from "../src/terminal.ts";
import { FakeTerminal } from "./fixtures/fake-terminal.ts";

function banner(env: Record<string, string | undefined> = {}, columns?: number, interactive = true): string {
  const terminal = new FakeTerminal({ interactive, columns });
  writeRunBanner(terminal, env);
  return terminal.output;
}

const plain = [
  "      0000000",
  "   00000   00000",
  " 0000         0000",
  "0000           0000",
  "000             000   monad",
  "0000           0000",
  " 0000         0000",
  "   00000   00000",
  "      0000000",
  "",
].join("\n");

const foreground = /\[38;2;(\d+);(\d+);(\d+)m/g;

test("a noninteractive run writes nothing even with colour requested", () => {
  expect(banner({ COLORTERM: "truecolor", FORCE_COLOR: "1" }, 80, false)).toBe("");
});

test("plain terminals get the same ring of zeroes and name without any escapes", () => {
  for (const env of [{ NO_COLOR: "1" }, { NO_COLOR: "0" }, { TERM: "dumb" }]) {
    expect(banner({ ...env, COLORTERM: "truecolor" }, 27)).toBe(plain);
  }
});

test("an empty NO_COLOR asks for nothing, as no-color.org has it, in the banner and in a run", () => {
  expect(allowsColor({ NO_COLOR: "" })).toBe(true);
  expect(banner({ NO_COLOR: "", COLORTERM: "truecolor" })).toBe(banner({ COLORTERM: "truecolor" }));
});

test("the word moves below the ring or stands alone when width is limited", () => {
  const stacked = `${plain.replace("   monad", "")}       monad\n`;
  for (const width of [0, 4, 5, 18, 19, 26, 27, 80]) {
    const expected = width < 5 ? "" : width < 19 ? "monad\n" : width < 27 ? stacked : plain;
    for (const env of [{}, { COLORTERM: "24bit" }, { TERM: "dumb" }]) {
      const output = banner(env, width);
      expect(stripVTControlCharacters(output)).toBe(expected);
      if (width < 5) expect(output).toBe("");
    }
  }
});

test("24-bit output uses the app colours and resets before each newline", () => {
  const output = banner({ COLORTERM: "truecolor" });
  expect(stripVTControlCharacters(output)).toBe(plain);
  expect(banner({ COLORTERM: "24BIT" })).toBe(output);
  const colors = [...output.matchAll(foreground)].map(
    ([, r, g, b]) => (Number(r) << 16) | (Number(g) << 8) | Number(b),
  );
  expect(new Set(colors)).toEqual(
    new Set([0xa34cc1, 0x885cd4, 0x74b3ce, 0x83c6bd, 0xa6d977, 0xc7b85f, 0xd2a994, 0xd1355a]),
  );
  for (const line of output.trimEnd().split("\n")) expect(line.endsWith("\x1b[0m")).toBe(true);
});

test("other colour terminals get the nearest fixed xterm swatch for each colour", () => {
  const output = banner({ TERM: "xterm-256color" });
  expect(banner({ COLORTERM: "yes" })).toBe(output);
  const levels = [0, 95, 135, 175, 215, 255];
  const palette = levels.flatMap((r) => levels.flatMap((g) => levels.map((b) => [r, g, b])));
  for (let gray = 8; gray <= 238; gray += 10) palette.push([gray, gray, gray]);

  const expected = banner({ COLORTERM: "24bit" }).replace(
    foreground,
    (_, r, g, b) => {
      const errors = palette.map(([red, green, blue]) =>
        (red! - Number(r)) ** 2 + (green! - Number(g)) ** 2 + (blue! - Number(b)) ** 2,
      );
      return `[38;5;${16 + errors.indexOf(Math.min(...errors))}m`;
    },
  );
  expect(output).toBe(expected);
});
