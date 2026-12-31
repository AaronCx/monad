import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AppErrorSchema,
  appSignedText,
  NewPromptSchema,
  NewSessionSchema,
  PICTURE_KIND,
  PROMPT_TEXT_MAX_BYTES,
  PromptReceiptSchema,
  QueueSchema,
  ReadAttachmentSchema,
  SessionOptionsSchema,
  SessionSummarySchema,
  sha256Hex,
  StoredAttachmentSchema,
  TEXT_KIND,
} from "../src/index.ts";

/** photos-examples.json and files-examples.json as both sides write them. What a monadd answers: apps/daemon/test/app-photos-examples.test.ts. */
const read = (file: string) => JSON.parse(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"));

const BODIES = { sessions: NewSessionSchema, prompt: NewPromptSchema, read: ReadAttachmentSchema };
const ANSWERS = { attachments: StoredAttachmentSchema, sessions: SessionSummarySchema, prompt: PromptReceiptSchema, queue: QueueSchema, options: SessionOptionsSchema };

test.each([
  ["photos-examples.json", ["200", "400 invalid_request", "404 not_found", "409 attachment_missing", "409 prompt_id_reused", "415 attachment_refused"]],
  ["files-examples.json", ["200", "409 attachment_missing", "413 message_too_large", "415 attachment_refused"]],
])("%s: every request and answer has its shape, a picture or file is named by its bytes, and what is signed is the request", (file, answers) => {
  const examples = read(file);
  const seen = new Set<string>();
  for (const { name, method, target, signed, body, bytes, times = 1, signedText, status, answer, answerBytes } of examples.requests) {
    const path = target.split("/").at(-1);
    if (body !== undefined && name !== "a message of nothing") {
      expect<unknown>({ name, body: BODIES[path as keyof typeof BODIES].parse(body) }).toEqual({ name, body });
    }
    if (answerBytes !== undefined) {
      expect([name, sha256Hex(Buffer.from(answerBytes, "base64"))]).toEqual([name, body.sha256]);
    } else {
      const parsed = (status === 200 ? ANSWERS[path as keyof typeof ANSWERS] : AppErrorSchema).parse(answer);
      expect<unknown>({ name, answer: parsed }).toEqual({ name, answer });
    }
    if (bytes !== undefined && status === 200) {
      const sent = Buffer.concat(Array(times).fill(Buffer.from(bytes, "base64")));
      const kind = bytes.startsWith("/9j/") ? PICTURE_KIND : TEXT_KIND;
      expect([name, answer]).toEqual([name, { sha256: sha256Hex(sent), kind, size: sent.length }]);
      expect(kind === PICTURE_KIND || sent.length <= PROMPT_TEXT_MAX_BYTES).toBe(true);
    }
    seen.add(status === 200 ? "200" : `${status} ${answer.error.code}`);
    const fields = () => ({ method, target, machineId: examples.machineId, subjectId: examples.deviceId, nonce: examples.number, bodySha256: sha256Hex(JSON.stringify(body)) });
    expect([name, signedText]).toEqual([name, signed ? appSignedText(fields()) : undefined]);
  }
  expect([...seen].sort()).toEqual(answers);
});

test("a message of nothing is none", () => {
  const { requests } = read("photos-examples.json");
  expect(NewPromptSchema.safeParse(requests.find(({ name }: { name: string }) => name === "a message of nothing").body).success).toBe(false);
});
