import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  AgreeToProviderSchema,
  AppErrorSchema,
  appSignedText,
  ChangeOptionsSchema,
  NewSessionSchema,
  PermissionsOfferSchema,
  QuestionCardSchema,
  SessionOptionsSchema,
  SessionSummarySchema,
  sha256Hex,
} from "../src/index.ts";

/** opencode-examples.json as both sides write it. What a monadd answers: apps/daemon/test/app-opencode-examples.test.ts. */
const examples = JSON.parse(readFileSync(new URL("../src/opencode-examples.json", import.meta.url), "utf8"));

test("every request and answer has its shape, and what is signed is the request", () => {
  const seen = new Set<string>();
  for (const { name, method, target, signed, body, signedText, status, answer } of examples.requests) {
    const path = target.split("?")[0].split("/").at(-1);
    const shape = path === "sessions" ? NewSessionSchema : path === "options" ? ChangeOptionsSchema : AgreeToProviderSchema;
    expect<unknown>({ name, body: shape.parse(body) }).toEqual({ name, body });
    const parsed = (status !== 200 ? AppErrorSchema : path === "options" ? SessionOptionsSchema : SessionSummarySchema).parse(answer);
    expect<unknown>({ name, answer: parsed }).toEqual({ name, answer });
    seen.add(status === 200 ? "200" : `${status} ${answer.error.code}`);
    const fields = { method, target, machineId: examples.machineId, subjectId: examples.deviceId, nonce: examples.number, bodySha256: sha256Hex(JSON.stringify(body)) };
    expect([name, signedText]).toEqual([name, signed ? appSignedText(fields) : undefined]);
  }
  expect([...seen].sort()).toEqual([
    "200", "400 backend_unavailable", "400 effort_unavailable", "400 mode_refused", "400 model_unavailable", "403 permissions_refused", "409 prompt_id_reused", "502 start_failed",
  ]);
});

test("the offers and the cards have theirs", () => {
  expect(examples.offers.map((offer: unknown) => PermissionsOfferSchema.parse(offer))).toEqual(examples.offers);
  for (const { name, card } of examples.cards) {
    expect({ name, card: QuestionCardSchema.parse(card) }).toEqual({ name, card });
  }
});
