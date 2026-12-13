import { describe, expect, test } from "bun:test";
import { capOutput, OUTPUT_LIMIT, Secrets } from "../../src/native/output.ts";
import { SECRET } from "./helpers.ts";

function capText(text: string, secrets: Secrets): string {
  const bytes = Buffer.from(text);
  return capOutput(bytes.length, (start, end) => bytes.subarray(start, end), secrets);
}

describe("Secrets", () => {
  test("replaces every key, the longest first, wherever it is", () => {
    const secrets = new Secrets([SECRET, `${SECRET}-longer`]);
    expect(secrets.scrub(`a ${SECRET}-longer b ${SECRET}${SECRET}`)).toBe("a [redacted] b [redacted][redacted]");
    expect(secrets.scrubDeep({ [SECRET]: [1, null, { x: `=${SECRET}` }] })).toEqual({
      "[redacted]": [1, null, { x: "=[redacted]" }],
    });
  });

  test("leaves values under 8 characters alone", () => {
    const secrets = new Secrets(["", "key", "1234567"]);
    expect(secrets.scrub("key 1234567")).toBe("key 1234567");
    expect(secrets.longest).toBe(0);
  });
});

describe("capOutput", () => {
  const none = new Secrets([]);

  test("returns what fits whole, and says exactly how much it cut", () => {
    const fits = "x".repeat(OUTPUT_LIMIT);
    expect(capText(fits, none)).toBe(fits);
    expect(capText(`${fits}y`, none)).toBe(
      `${"x".repeat(8000)}\n[... 1 bytes cut from the middle ...]\n${"x".repeat(7999)}y`,
    );
  });

  test("a cut through a character is lenient and stays within the limit", () => {
    const text = capText("é".repeat(10_001), none);
    expect(text).toContain("[... 4002 bytes cut from the middle ...]");
    expect(text.length).toBeLessThan(OUTPUT_LIMIT);
  });

  test("a key across either cut never shows in part", () => {
    const secrets = new Secrets([SECRET]);
    const part = SECRET.slice(0, 8);
    const tailPart = SECRET.slice(-8);
    for (let offset = -SECRET.length - 2; offset <= 2; offset += 1) {
      for (const before of ["", SECRET]) {
        const head = `${before}${"a".repeat(8000 + offset - before.length)}${SECRET}`;
        const tail = `${SECRET}${"b".repeat(8000 + offset - before.length)}${before}`;
        const text = capText(`${head}${"m".repeat(9000)}${tail}`, secrets);
        expect(text).toContain("bytes cut from the middle");
        expect(text).not.toContain(part);
        expect(text).not.toContain(tailPart);
      }
    }
  });
});
