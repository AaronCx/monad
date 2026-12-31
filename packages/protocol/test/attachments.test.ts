import { describe, expect, test } from "bun:test";
import { AttachmentSchema, NewPromptSchema, QueueSchema, ReadAttachmentSchema, StoredAttachmentSchema } from "../src/index.ts";

/** The shapes of a message with pictures and text files (decision record 0024). */

const [ONE, TWO] = ["a".repeat(64), "b".repeat(64)] as const;
const picture = (sha256: string = ONE, name = "Photo 1.jpg") => ({ sha256, name });
const takes = (more: object) => NewPromptSchema.safeParse({ id: "m1", text: "What is this?", ...more }).success;

describe("a message with pictures", () => {
  test("names one to five, none twice, and without any the field is not there", () => {
    const many = (count: number) => Array.from({ length: count }, (_, at) => picture(String(at).repeat(64)));
    expect([1, 5, 6, 0].map((count) => takes({ attachments: many(count) }))).toEqual([true, true, false, false]);
    expect(takes({ attachments: [picture(ONE), picture(TWO)] })).toBe(true);
    expect(takes({ attachments: [picture(ONE), picture(ONE, "Another name.jpg")] })).toBe(false);
    expect(NewPromptSchema.parse({ id: "m1", text: "Words" })).toEqual({ id: "m1", text: "Words" });
    expect(takes({ attachments: null })).toBe(false);
  });

  test("can do without words, and one without pictures cannot", () => {
    expect(takes({ text: "", attachments: [picture()] })).toBe(true);
    expect(takes({ text: "" })).toBe(false);
    expect(takes({ text: "", attachments: [] })).toBe(false);
    // Claude's interface refuses a text of blanks alone, so beside a picture that is none.
    expect(NewPromptSchema.parse({ id: "m1", text: " \n", attachments: [picture()] }).text).toBe("");
  });

  test("names a picture by its hash and a name to show, and by nothing else", () => {
    for (const sha256 of [ONE.toUpperCase(), ONE.slice(1), `${ONE}a`, `../${ONE.slice(3)}`, "", `${ONE}\n`]) {
      expect({ sha256, ok: takes({ attachments: [{ sha256, name: "a" }] }) }).toEqual({ sha256, ok: false });
      expect({ sha256, ok: ReadAttachmentSchema.safeParse({ sha256 }).success }).toEqual({ sha256, ok: false });
    }
    expect(takes({ attachments: [{ sha256: ONE }] })).toBe(false);
    expect(takes({ attachments: [{ ...picture(), path: "/etc/passwd" }] })).toBe(false);
    expect(takes({ attachments: [{ ...picture(), size: 3 }] })).toBe(false);
  });

  test("shows a name as it reads, or refuses it", () => {
    const named = (name: string) => NewPromptSchema.safeParse({ id: "m1", text: "", attachments: [picture(ONE, name)] }).data?.attachments?.[0]?.name;
    expect(named("  Photo\n 1.jpg ")).toBe("Photo 1.jpg");
    expect(named("x".repeat(120))).toBe("x".repeat(120));
    for (const name of ["", " ", "x".repeat(121), "gpj\u202e.exe", "a\u200bb", "a\u0000b"]) {
      expect([name, named(name)]).toEqual([name, undefined]);
    }
  });
});

test("what monadd tells of a picture or a file has its kind and its size", () => {
  const stored = { sha256: ONE, kind: "image/jpeg", size: 412_345 };
  expect<unknown>(StoredAttachmentSchema.parse(stored)).toEqual(stored);
  const kinds = ["image/jpeg", "text/plain", "image/png", "application/pdf", "text/html"];
  expect(kinds.filter((kind) => StoredAttachmentSchema.safeParse({ ...stored, kind }).success)).toEqual(["image/jpeg", "text/plain"]);
  expect<unknown>(AttachmentSchema.parse({ ...stored, name: "Photo 1.jpg" })).toEqual({ ...stored, name: "Photo 1.jpg" });
  const waits = { id: "m1", text: "", queuedAt: "2026-12-30T10:00:00.000Z", deviceId: null };
  const queue = (more: object) => ({ sessionId: "01a2828f-ee81-7000-82f0-a9a7b63225da", held: false, prompts: [{ ...waits, ...more }] });
  expect(QueueSchema.safeParse(queue({ attachments: [{ ...stored, name: "Photo 1.jpg" }] })).success).toBe(true);
  expect(QueueSchema.safeParse(queue({})).success).toBe(true);
});
