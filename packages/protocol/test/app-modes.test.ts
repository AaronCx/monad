import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  APP_CAPABILITIES,
  AppErrorSchema,
  appSignedText,
  EmptyBodySchema,
  NewPromptSchema,
  NewSessionSchema,
  PermissionsChangedPayloadSchema,
  PermissionsOfferSchema,
  PermissionsQuerySchema,
  PermissionsReasonSchema,
  PermissionsRefusalSchema,
  PermissionsSchema,
  PromptReceiptSchema,
  QueueWithSignaturesSchema,
  SessionSummarySchema,
  StopAskingQuerySchema,
  sha256Hex,
  signableFields,
} from "../src/index.ts";

/**
 * modes-v1 and auto-v1 (decision record 0018) as both sides write them: the examples that the app's tests are to read too, and
 * the words in an address. What a monadd answers to them: apps/daemon/test/app-permissions.test.ts.
 */

const read = (file: string) => JSON.parse(readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8"));
const examples = read("modes-examples.json");
const auto = read("auto-examples.json");

interface Example {
  name: string;
  phone?: string;
  method: string;
  target: string;
  signed: boolean;
  body?: unknown;
  signedText?: string;
  status: number;
  answer: Record<string, unknown>;
}
const requests = examples.requests as Example[];
const all: Array<[Example, { machineId: string; deviceId: string; number: string }]> = [
  ...requests.map((request): [Example, typeof examples] => [request, examples]),
  ...(auto.requests as Example[]).map((request): [Example, typeof auto] => [request, auto]),
];

describe("the examples of modes-v1 and auto-v1", () => {
  test("every answer has its shape, and nothing beside it", () => {
    const seen = new Set<string>();
    for (const [{ name, target, status, answer }] of all) {
      const path = target.split("?")[0]?.split("/").at(-1);
      const shape = status !== 200 ? AppErrorSchema : path === "prompt" ? PromptReceiptSchema : path === "queue" ? QueueWithSignaturesSchema : SessionSummarySchema;
      expect<unknown>({ name, answer: shape.parse(answer) }).toEqual({ name, answer });
      seen.add(`${path} ${status}`);
    }
    expect([...seen].sort()).toEqual([
      "ask-again 200", "asking 200", "asking 400", "asking 403", "asking 409",
      "prompt 200", "prompt 401", "prompt 409", "queue 200", "sessions 200", "sessions 403", "sessions 409",
    ]);
    expect(APP_CAPABILITIES).toEqual(expect.arrayContaining([examples.capability, auto.capability]));
    expect([examples.capability, auto.capability]).toEqual(["modes-v1", "auto-v1"]);
  });

  test("the text that is signed has the address with its word, and the hash of the body", () => {
    let signed = 0;
    for (const [{ name, phone, method, target, body, signedText, ...rest }, { machineId, deviceId: subjectId, number: nonce }] of all) {
      expect([name, signedText !== undefined]).toEqual([name, rest.signed && phone === undefined]);
      if (signedText !== undefined) {
        const fields = { method, target, machineId, subjectId, nonce, bodySha256: sha256Hex(JSON.stringify(body)) };
        expect([name, signableFields(fields), appSignedText(fields)]).toEqual([name, true, signedText]);
        expect(signedText.split("\n")[2]).toBe(target);
        signed += 1;
      }
    }
    expect(signed).toBeGreaterThan(8);
  });

  test("the bodies are those of before: none has a word for who says yes", () => {
    for (const [{ name, method, target, body }] of all) {
      if (method === "GET") {
        expect(body).toBeUndefined();
        continue;
      }
      const path = target.split("?")[0] as string;
      const schema = path.endsWith("/sessions") ? NewSessionSchema : path.endsWith("/prompt") ? NewPromptSchema : EmptyBodySchema;
      expect<unknown>({ name, body: schema.parse(body) }).toEqual({ name, body });
      expect(schema.safeParse({ ...(body as object), permissions: "skip" }).success).toBe(false);
    }
  });

  test("the offers, the events and the reasons are whole", () => {
    for (const offers of [examples, auto].flatMap((file) => Object.values(file.offers as Record<string, unknown[]>))) {
      const parsed = offers.map((offer) => PermissionsOfferSchema.parse(offer));
      expect<unknown>(parsed).toEqual(offers);
      expect(parsed.map(({ id }) => id)).toEqual([...PermissionsSchema.options]);
      for (const { offered, reason, message } of parsed) {
        expect([reason === undefined, message === undefined]).toEqual([offered, offered]);
      }
    }
    for (const event of [...examples.events, ...auto.events]) {
      expect(PermissionsChangedPayloadSchema.parse(event)).toEqual(event);
    }
    const reasons = (list: Array<{ reason: string }>) => list.map(({ reason }) => reason);
    expect(new Set(reasons(auto.events))).toEqual(new Set(PermissionsReasonSchema.options));
    // What an app of modes-v1 knows stays as it is, and what auto-v1 adds is said of `auto` alone.
    expect([...reasons(examples.reasons), ...reasons(auto.reasons).slice(0, -1)]).toEqual([...PermissionsRefusalSchema.options]);
    expect(reasons(auto.reasons).slice(-1)).toEqual(["allow_on_computer"]);
    expect(reasons(examples.events)).not.toContain("model");
  });
});

test("the word in an address: one of three, and to stop asking one of two", () => {
  expect(PermissionsQuerySchema.parse({})).toEqual({});
  for (const permissions of PermissionsSchema.options) {
    expect(PermissionsQuerySchema.parse({ permissions })).toEqual({ permissions });
    expect(StopAskingQuerySchema.safeParse({ permissions }).success).toBe(permissions !== "ask");
  }
  expect(StopAskingQuerySchema.safeParse({}).success).toBe(false);
  for (const query of [{ permissions: "" }, { permissions: "all" }, { permissions: "Skip" }, { permissions: "skip", mode: "fix" }, { mode: "skip" }]) {
    expect([PermissionsQuerySchema.safeParse(query).success, StopAskingQuerySchema.safeParse(query).success]).toEqual([false, false]);
  }
});

test("a summary of a session that does not ask", () => {
  for (const [file, word] of [[requests, "skip"], [auto.requests, "auto"]] as Array<[Example[], string]>) {
    const { answer } = file.find(({ answer }) => answer.permissionsUntil !== undefined) as Example;
    expect(answer).toMatchObject({ mode: word, permissions: word, signsMessages: true });
  }
  const { answer } = requests.find(({ answer }) => answer.permissionsUntil !== undefined) as Example;
  for (const more of [{ permissions: "all" }, { permissions: undefined }, { permissionsBy: "Pocket" }, { permissionsUntil: null }]) {
    expect({ more, ok: SessionSummarySchema.safeParse({ ...answer, ...more }).success }).toEqual({ more, ok: false });
  }
});
