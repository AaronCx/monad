import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AppErrorSchema,
  appSignedText,
  ATTACHMENT_KIND,
  NewPromptSchema,
  NewSessionSchema,
  PromptReceiptSchema,
  QueueSchema,
  ReadAttachmentSchema,
  SessionOptionsSchema,
  SessionSummarySchema,
  sha256Hex,
  StoredAttachmentSchema,
} from "../src/index.ts";

/** photos-examples.json as both sides write it. What a monadd answers: apps/daemon/test/app-photos-examples.test.ts. */
const examples = JSON.parse(readFileSync(new URL("../src/photos-examples.json", import.meta.url), "utf8"));

const BODIES = { sessions: NewSessionSchema, prompt: NewPromptSchema, read: ReadAttachmentSchema };
const ANSWERS = { attachments: StoredAttachmentSchema, sessions: SessionSummarySchema, prompt: PromptReceiptSchema, queue: QueueSchema, options: SessionOptionsSchema };

test("every request and answer has its shape, a picture is named by its bytes, and what is signed is the request", () => {
  const seen = new Set<string>();
  for (const { name, method, target, signed, body, bytes, signedText, status, answer, answerBytes } of examples.requests) {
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
      const picture = Buffer.from(bytes, "base64");
      expect([name, answer]).toEqual([name, { sha256: sha256Hex(picture), kind: ATTACHMENT_KIND, size: picture.length }]);
    }
    seen.add(status === 200 ? "200" : `${status} ${answer.error.code}`);
    const fields = () => ({ method, target, machineId: examples.machineId, subjectId: examples.deviceId, nonce: examples.number, bodySha256: sha256Hex(JSON.stringify(body)) });
    expect([name, signedText]).toEqual([name, signed ? appSignedText(fields()) : undefined]);
  }
  expect([...seen].sort()).toEqual(["200", "400 invalid_request", "404 not_found", "409 attachment_missing", "409 prompt_id_reused", "415 attachment_refused"]);
  expect(NewPromptSchema.safeParse(examples.requests.find(({ name }: { name: string }) => name === "a message of nothing").body).success).toBe(false);
});
