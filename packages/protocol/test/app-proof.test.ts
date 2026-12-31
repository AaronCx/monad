import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  ANSWER_HEADER,
  ANSWER_MAX_BYTES,
  ANSWER_PROOF_DOMAIN,
  ANSWER_SEAL_DOMAIN,
  type AnswerFields,
  AnswerSchema,
  APP_ERROR_CODES,
  APP_SIGNATURE_DOMAIN,
  AppConfigSchema,
  AppSearchRequestSchema,
  BODY_HEADER,
  answerDoorFits,
  answerProofText,
  answerSealText,
  appSignedText,
  CLOCK_WINDOW_MS,
  DEVICE_HEADER,
  DOOR_HEADER,
  fromBase64Url,
  HOME_LINK_PREFIX,
  KEY_HEADER,
  machineExchange,
  NewPromptSchema,
  NO_APPROVAL,
  NO_TAILNET_ADDRESS,
  NONCE_HEADER,
  NUMBER_HEADER,
  openAnswer,
  openBody,
  PAIRING_COMMIT_DOMAIN,
  type PairingDigitsFields,
  PairingKeysSchema,
  PROOF_DIGITS_DOMAIN,
  PROOF_DONE_DIGITS_DOMAIN,
  PROOF_ERRORS,
  PROOF_HEADER,
  PROOF_LINK_PREFIX,
  ProofAddressSchema,
  ProofIdSchema,
  ProofPairRequestSchema,
  ProofPairResponseSchema,
  ProofPairTokenRequestSchema,
  type ProofPairTokenResponse,
  ProofPairTokenResponseSchema,
  ProofSchema,
  type ProofPairingLink,
  pairingCommit,
  parseProofPairingLink,
  parseStreamProofEvent,
  phoneExchange,
  PromptReceiptSchema,
  proofFits,
  proofPairingDigits,
  proofPairingDoneDigits,
  proofPairingLink,
  publicKeyOf,
  QuestionListSchema,
  REQUEST_NUMBERS_MAX,
  REQUEST_PROOF_DOMAIN,
  REQUEST_SEAL_DOMAIN,
  type RequestFields,
  RequestNumbers,
  RequestTargetSchema,
  requestProofText,
  requestSealText,
  SEAL_OVERHEAD_BYTES,
  SearchResponseSchema,
  SIGNATURE_HEADER,
  sealAnswer,
  sealBody,
  sha256Hex,
  signProof,
  streamOpener,
  streamProofEvent,
  streamProofText,
  streamSealer,
  TailnetAddressSchema,
  TARGET_MAX_BYTES,
  TIME_HEADER,
  timeFits,
  toBase64Url,
  WaySchema,
} from "../src/index.ts";
import { privateKeyObject, proofVectors, type Refusal, signerFromFile, testKey, VECTORS_FILE, type Wrong, withProof } from "./proof-vectors.ts";

const file = readFileSync(VECTORS_FILE, "utf8");
const vectors = JSON.parse(file).proof as ReturnType<typeof proofVectors>;
const fileKeys = JSON.parse(file).publicKeys as { invalid: Array<{ value: string }> };
const { testKeys: keys } = vectors;

const bytes = (text: string): Uint8Array => fromBase64Url(text) as Uint8Array;
const utf8 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));

type Request = (typeof vectors.requests)[number];
type Seal = (typeof vectors.seals)[number];
type Answer = (typeof vectors.answers)[number];
type Stream = (typeof vectors.streams)[number];

/** The right example of a wrong one, with what is wrong put in place. */
function changed<T extends { name: string }>(rights: readonly T[], wrong: Wrong): T {
  const right = rights.find((r) => r.name === wrong.of);
  if (!right || Object.keys(wrong.change).some((field) => !(field in right))) {
    throw new Error(`"${wrong.name}" changes nothing of a right example`);
  }
  return { ...right, ...wrong.change };
}

/** What a reader of one example does: "ok", or why it is refused. */
function verdict(publicKey: string, text: () => string, proof: string): "ok" | Refusal {
  let made: string;
  try {
    made = text();
  } catch {
    return "form";
  }
  if (!ProofSchema.safeParse(proof).success) {
    return "form";
  }
  return proofFits(publicKey, made, proof) ? "ok" : "proof";
}

/** As monadd reads it: the proof from the headers alone, and then whether the body is the one that they name. */
function ofRequest(r: Request): "ok" | Refusal {
  const headers = verdict(keys.request.publicKey, () => requestProofText(r), r.proof);
  return headers === "ok" && sha256Hex(bytes(r.sentBody)) !== r.bodySha256 ? "body" : headers;
}
const ofAnswer = (a: Answer) => verdict(keys.machineSign.publicKey, () => answerProofText(a, bytes(a.sentBody)), a.proof);
const ofStream = (s: Stream) => verdict(keys.machineSign.publicKey, () => streamProofText(s), s.proof);

/** The computer's half of an example's exchange, and the phone's: from its one-off key and the agree key. */
const atMonadd = (oneOffKey: string) => machineExchange(oneOffKey, privateKeyObject(keys.machineAgree));
const onPhone = (c: { oneOffPrivateKey: string; oneOffKey: string }) =>
  phoneExchange(keys.machineAgree.publicKey, privateKeyObject({ privateKey: c.oneOffPrivateKey, publicKey: c.oneOffKey }));

const byName = <T extends { name: string }>(cases: readonly T[]) => cases.map((c) => [c.name, c] as const);

/** For each of these fields, the ways in which some wrong example is refused for it. */
function covered(wrongs: readonly Wrong[], fields: readonly string[]): Record<string, string> {
  return Object.fromEntries(
    fields.map((field) => [
      field,
      [...new Set(wrongs.filter((w) => Object.keys(w.change).join() === field).map((w) => w.refusedBy))].sort().join(),
    ]),
  );
}

describe("the vectors (app-vectors.json, proof)", () => {
  test("come out the same when they are made again", () => {
    const again = proofVectors(
      signerFromFile(vectors, (_key, text) => {
        throw new Error(`no signature in the file fits ${JSON.stringify(text)}: run packages/protocol/test/proof-vectors.ts`);
      }),
    );
    expect(again).toEqual(vectors);
    expect(withProof(file, again)).toBe(file);
  });

  test("use keys that anybody can make from a label, and say so", () => {
    expect(keys.request).toEqual(testKey("the phone's request key"));
    expect(keys.note).toContain("Never use one for anything but a test");
    for (const key of [keys.approval, keys.request, keys.machineSign, keys.machineAgree, keys.other]) {
      expect(proofFits(key.publicKey, "x", signProof(privateKeyObject(key), "x"))).toBe(true);
      expect(publicKeyOf(privateKeyObject(key))).toBe(key.publicKey);
    }
  });

  test("name the headers, the domains and the event as the code does", () => {
    expect(Object.values(vectors.headers).map((name) => name.toLowerCase())).toEqual([
      DEVICE_HEADER,
      DOOR_HEADER,
      TIME_HEADER,
      NUMBER_HEADER,
      KEY_HEADER,
      BODY_HEADER,
      PROOF_HEADER,
      NONCE_HEADER,
      SIGNATURE_HEADER,
      ANSWER_HEADER,
    ]);
    const texts = [APP_SIGNATURE_DOMAIN, REQUEST_PROOF_DOMAIN, ANSWER_PROOF_DOMAIN, REQUEST_SEAL_DOMAIN, ANSWER_SEAL_DOMAIN];
    const domains = [...texts, PAIRING_COMMIT_DOMAIN, PROOF_DIGITS_DOMAIN, PROOF_DONE_DIGITS_DOMAIN];
    expect(domains).toEqual([
      "monad-app-v1",
      "monad-app-req-v1",
      "monad-app-res-v1",
      "monad-app-seal-v1",
      "monad-app-res-seal-v1",
      "monad-pair-commit-v1",
      "monad-pair-v3",
      "monad-pair-done-v1",
    ]);
    expect(Object.values(vectors.domains)).toEqual(domains.slice(1));
  });

  test("have a wrong example for each field", () => {
    const both = "form,proof";
    const requestFields = ["method", "target", "address", "machineId", "deviceId", "door", "time", "number"];
    const signedToo = ["oneOffKey", "approvalNonce", "approvalSignature", "bodySha256", "proof"];
    expect(covered(vectors.wrongRequests, [...requestFields, ...signedToo, "sentBody"])).toEqual({
      ...Object.fromEntries([...requestFields, ...signedToo].map((field) => [field, both])),
      sentBody: "body",
    });
    const answerFields = ["deviceId", "door", "number", "answerNumber", "status"];
    expect(covered(vectors.wrongAnswers, [...answerFields, "proof", "sentBody"])).toEqual({
      ...Object.fromEntries([...answerFields, "proof"].map((field) => [field, both])),
      sentBody: "proof",
    });
    expect(covered(vectors.wrongStreams, ["deviceId", "door", "number", "answerNumber", "proof"])).toEqual({
      deviceId: both,
      door: both,
      number: both,
      answerNumber: both,
      proof: both,
    });
    for (const field of [...requestFields, "oneOffKey", "sentBody"]) {
      expect(covered(vectors.wrongSeals, [field])).toEqual({ [field]: "seal" });
    }
    for (const field of [...answerFields, "oneOffKey", "sentBody"]) {
      expect(covered(vectors.wrongAnswerSeals, [field])).toEqual({ [field]: "seal" });
    }
    expect(covered(vectors.wrongCommits, ["reveal", "commit"])).toEqual({ reveal: "commit,form", commit: "commit,form" });
    for (const field of ["secret", "approvalKey", "requestKey", "signKey", "agreeKey", "reveal", "random"]) {
      expect(covered(vectors.wrongDigits, [field])).toEqual({ [field]: "form" });
    }
    expect(covered(vectors.wrongDone, ["done"])).toEqual({ done: "done" });
  });

  test("hold both limits of a status, and the wrong forms of an approval", () => {
    const statuses = vectors.wrongAnswers.flatMap((w) => (w.refusedBy === "form" && "status" in w.change ? [Number(w.change.status)] : []));
    expect(statuses.sort((a, b) => a - b)).toEqual([99, 199, 300, 307, 308, 399, 600]);
    const answer = vectors.answers[0] as Answer;
    // The statuses beside them have their form, and the signature is over another one.
    expect([200, 299, 400, 599].map((status) => ofAnswer({ ...answer, status }))).toEqual(["ok", "proof", "proof", "proof"]);
    const lengths = (field: "approvalNonce" | "approvalSignature") =>
      vectors.wrongRequests
        .filter((w) => w.refusedBy === "form" && Object.keys(w.change).join() === field && w.change[field] !== NO_APPROVAL)
        .map((w) => [Buffer.from(String(w.change[field]), "base64url").length, String(w.change[field]).endsWith("\n")]);
    expect(lengths("approvalNonce")).toEqual([[31, false], [33, false], [32, true]]);
    const [short, der, behind] = lengths("approvalSignature");
    expect([short, behind]).toEqual([[63, false], [64, true]]);
    expect(der?.[0]).toBeGreaterThan(64);
  });
});

describe("what has one spelling", () => {
  test.each([
    ["targets", vectors.targets, RequestTargetSchema],
    ["addresses", vectors.addresses, ProofAddressSchema],
    ["tailnetAddresses", vectors.tailnetAddresses, TailnetAddressSchema],
    ["ids", vectors.ids, ProofIdSchema],
  ] as const)("%s", (_name, { right, wrong }, schema) => {
    for (const value of right) {
      expect({ value, taken: schema.safeParse(value).success }).toEqual({ value, taken: true });
    }
    for (const { value } of wrong) {
      expect({ value, taken: schema.safeParse(value).success }).toEqual({ value, taken: false });
    }
  });

  test("app.json takes only the address that the proof can sign", () => {
    const { machineId } = vectors.links[0] as ProofPairingLink;
    const taken = (address: string) => ({ address, taken: AppConfigSchema.safeParse({ machineId, address }).success });
    for (const address of vectors.addresses.right) {
      expect(taken(address)).toEqual({ address, taken: true });
    }
    for (const { value } of vectors.addresses.wrong) {
      expect(taken(value)).toEqual({ address: value, taken: false });
    }
  });

  test("a URL parser leaves a right address and a right target alone", () => {
    for (const address of vectors.addresses.right) {
      for (const target of vectors.targets.right) {
        const url = new URL(`${address}${target}`);
        expect([url.origin, `${url.pathname}${url.search}`]).toEqual([address, target]);
      }
    }
  });

  test("whatever has the form of an address or a target, a URL parser leaves alone", () => {
    // The same 40,000 inputs every time: a small generator of its own, no Math.random.
    let state = 1;
    const pick = (from: readonly string[]): string => {
      state = (state * 48_271) % 2_147_483_647;
      return from[state % from.length] as string;
    };
    const join = (count: number, from: readonly string[]) => Array.from({ length: count }, () => pick(from)).join("");
    let addresses = 0;
    let targets = 0;
    for (let i = 0; i < 20_000; i += 1) {
      const address = `https://${join(1 + (i % 9), ["a", "x", "n", "xn--", "0", "1", "0x", "-", ".", "f"])}:${pick(["1", "80", "443", "7443", "65535"])}`;
      if (ProofAddressSchema.safeParse(address).success) {
        addresses += 1;
        expect(new URL(address).origin).toBe(address);
      }
      const target = `/${join(1 + (i % 9), ["a", "Z", "9", ".", "/", "~", "?", "&", "=", "%2F", "%2E", "%2e", "%5B", "%", "[", ";", "+"])}`;
      if (RequestTargetSchema.safeParse(target).success) {
        targets += 1;
        const url = new URL(`https://a.ts.net:7443${target}`);
        expect(`${url.pathname}${url.search}`).toBe(target);
      }
    }
    expect(addresses).toBeGreaterThan(1_000);
    expect(targets).toBeGreaterThan(1_000);
  });
});

describe("a request's proof", () => {
  test.each(byName(vectors.requests))("%s", (_name, r) => {
    expect(sha256Hex(bytes(r.sentBody))).toBe(r.bodySha256);
    expect(requestProofText(r)).toBe(r.text);
    expect(r.text).toBe(
      [
        "monad-app-req-v1",
        r.method,
        r.target,
        r.address,
        r.machineId,
        r.deviceId,
        r.door,
        r.time,
        r.number,
        r.oneOffKey,
        r.approvalNonce,
        r.approvalSignature,
        r.bodySha256,
      ].join("\n"),
    );
    expect(r.text.split("\n")).toHaveLength(13);
    expect(ofRequest(r)).toBe("ok");
  });

  test.each(byName(vectors.wrongRequests))("refuses %s", (_name, wrong) => {
    expect(ofRequest(changed(vectors.requests, wrong))).toBe(wrong.refusedBy);
  });

  test("is checked by the bytes that were sent, a body of none included", () => {
    const empty = vectors.requests.filter((r) => r.sentBody === "");
    expect(empty.map((r) => r.method)).toEqual(["GET", "GET", "GET", "POST"]);
    expect(new Set(vectors.requests.map((r) => r.oneOffKey)).size).toBe(vectors.requests.length);
    for (const r of empty) {
      expect(r.bodySha256).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    }
  });

  test("does without a door where none is known, and a new pairing always", () => {
    const request = vectors.requests[0] as Request;
    const signable = (method: string, target: string, door: string) =>
      verdict(keys.request.publicKey, () => requestProofText({ ...request, method, target, door }), request.proof) !== "form";
    const { door } = vectors.requests[1] as Request;
    expect([signable("GET", "/app/v1/machine", "-"), signable("GET", "/app/v1/machine", door)]).toEqual([true, true]);
    expect([signable("POST", "/app/v1/pair", "-"), signable("POST", "/app/v1/pair", door)]).toEqual([true, false]);
    for (const [method, target] of [
      ["POST", "/app/v1/machine"],
      ["GET", "/app/v1/machine?x=1"],
      ["GET", "/app/v1/pair"],
      ["POST", "/app/v1/pair/token"],
      ["GET", "/app/v1/stream"],
    ] as const) {
      expect({ method, target, without: signable(method, target, "-"), with: signable(method, target, door) }).toEqual({
        method,
        target,
        without: false,
        with: true,
      });
    }
  });

  test("never throws over a signature, whatever it holds", () => {
    const { text } = vectors.requests[0] as Request;
    for (const proof of [toBase64Url(new Uint8Array(64)), toBase64Url(new Uint8Array(64).fill(0xff)), "", "\n", "x"]) {
      expect(proofFits(keys.request.publicKey, text, proof)).toBe(false);
    }
    expect(proofFits("", text, (vectors.requests[0] as Request).proof)).toBe(false);
  });
});

describe("the clock and the door", () => {
  test("a minute either way is taken, a millisecond more is not", () => {
    expect(CLOCK_WINDOW_MS).toBe(60_000);
    expect(vectors.window.slice(0, 5).map((w) => [Number(w.time) - w.now, w.fits])).toEqual([
      [0, true],
      [-60_000, true],
      [-60_001, false],
      [60_000, true],
      [60_001, false],
    ]);
    for (const w of vectors.window) {
      expect({ ...w, fits: timeFits(w.time, w.now) }).toEqual(w);
    }
    expect(vectors.window.slice(5).some((w) => w.fits)).toBe(false);
  });

  test("a number runs once, also at the edge of the window and after monadd's clock went back", () => {
    const numbers = new RequestNumbers();
    for (const step of vectors.numbers) {
      expect({ ...step, refused: numbers.take(step.time, step.number, step.now) ?? null }).toEqual(step);
    }
    expect(vectors.numbers.map((step) => step.refused)).toEqual([
      null,
      "request_repeated",
      "request_repeated",
      null,
      "request_repeated",
      "clock_differs",
      "clock_differs",
      null,
      null,
      null,
      "clock_differs",
    ]);
  });

  test("no number is forgotten early for a new one", () => {
    expect(REQUEST_NUMBERS_MAX).toBe(4_096);
    const numbers = new RequestNumbers();
    const now = 1_798_000_000_000;
    const number = (i: number) => toBase64Url(new Uint8Array(Uint32Array.of(i, 0, 0, 0).buffer));
    for (let i = 0; i < REQUEST_NUMBERS_MAX; i += 1) {
      expect(numbers.take(String(now), number(i), now)).toBeUndefined();
    }
    expect(numbers.take(String(now), number(REQUEST_NUMBERS_MAX), now)).toBe("too_many_requests");
    expect(numbers.take(String(now), number(0), now)).toBe("request_repeated");
    const later = now + CLOCK_WINDOW_MS + 1;
    expect(numbers.take(String(later), number(REQUEST_NUMBERS_MAX), later)).toBeUndefined();
  });

  test("a request that was refused because the clocks differ never runs later, whichever clock was ahead", () => {
    const now = 1_798_000_000_000;
    const number = (i: number) => toBase64Url(new Uint8Array(Uint32Array.of(i, 0, 0, 0).buffer));
    for (const ahead of [CLOCK_WINDOW_MS + 1, 600_000, 86_400_000]) {
      const numbers = new RequestNumbers();
      const time = String(now + ahead);
      expect(numbers.take(time, number(1), now)).toBe("clock_differs");
      // Whoever kept it sends it at every moment at which its time fits, and before and after.
      for (const off of [-CLOCK_WINDOW_MS - 1, -CLOCK_WINDOW_MS, 0, CLOCK_WINDOW_MS, CLOCK_WINDOW_MS + 1, 0]) {
        expect(numbers.take(time, number(1), now + ahead + off)).toBeOneOf(["clock_differs", "request_repeated"]);
      }
      expect(numbers.take(String(now + ahead + 1), number(2), now + ahead)).toBeUndefined();
    }
    // The computer's clock was ahead, and somebody puts it right at once.
    const back = new RequestNumbers();
    expect(back.take(String(now), number(1), now + 600_000)).toBe("clock_differs");
    expect(back.take(String(now), number(1), now + 5_000)).toBe("clock_differs");
    expect(back.take(String(now + 1), number(2), now + 5_000)).toBeUndefined();
    // The same number with an earlier time does not shorten what is remembered.
    const twice = new RequestNumbers();
    expect(twice.take(String(now + 900_000), number(1), now)).toBe("clock_differs");
    expect(twice.take(String(now + 600_000), number(1), now)).toBe("clock_differs");
    expect(twice.take(String(now + 900_000), number(1), now + 900_000)).toBe("request_repeated");
    // A time that is none leaves the memory as it is.
    expect(back.take("soon", number(3), now)).toBe("clock_differs");
    expect(back.take(String(now), number(1), now + 5_000)).toBe("clock_differs");
  });

  test("what ran is told as repeated for a minute after it ran, also when its time is over", () => {
    const now = 1_798_000_000_000;
    const [{ door: number }] = vectors.answers as [Answer];
    const numbers = new RequestNumbers();
    const time = String(now - 45_000);
    expect(numbers.take(time, number, now)).toBeUndefined();
    expect(numbers.take(time, number, now + 16_000)).toBe("request_repeated");
    expect(numbers.take(time, number, now + CLOCK_WINDOW_MS)).toBe("request_repeated");
    expect(numbers.take(time, number, now + CLOCK_WINDOW_MS + 1)).toBe("clock_differs");
    // And until its time is over, when the phone's clock is ahead.
    const ahead = new RequestNumbers();
    expect(ahead.take(String(now + 50_000), number, now)).toBeUndefined();
    expect(ahead.take(String(now + 50_000), number, now + 50_000 + CLOCK_WINDOW_MS)).toBe("request_repeated");
    expect(ahead.take(String(now + 50_000), number, now + 50_001 + CLOCK_WINDOW_MS)).toBe("clock_differs");
    // One that did not run is told as such for as long as its time does not fit.
    const early = String(now + 600_000);
    const other = toBase64Url(new Uint8Array(16));
    expect(numbers.take(early, other, now)).toBe("clock_differs");
    expect(numbers.take(early, other, now + 1)).toBe("clock_differs");
  });

  test("whatever the clocks do, nothing runs twice, nor after it was refused for its time", () => {
    let seed = 20_261_222;
    const random = (n: number): number => {
      seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
      return Math.floor((seed / 2 ** 32) * n);
    };
    const jumps = [-86_400_000, -600_000, -61_000, -30_000, 0, 1, 5_000, 30_000, 60_000, 60_001, 600_000, 86_400_000];
    for (let round = 0; round < 2_000; round += 1) {
      const numbers = new RequestNumbers();
      let now = 1_798_000_000_000;
      const sent: Array<{ time: string; number: string; harmless: boolean; over: boolean }> = [];
      for (let step = 0; step < 30; step += 1) {
        now += jumps[random(jumps.length)]!;
        const again = sent[random(sent.length + 1)];
        const request = again ?? { time: String(now + jumps[random(jumps.length)]!), number: `${step}`, harmless: random(4) === 0, over: false };
        if (!again) {
          sent.push(request);
        }
        const refused = numbers.take(request.time, request.number, now, request.harmless);
        if (refused === undefined) {
          expect({ round, step, over: request.over }).toEqual({ round, step, over: false });
          request.over = true;
        } else if (refused === "clock_differs" && !request.harmless) {
          request.over = true;
        }
      }
    }
  });

  test("nor does one that finds no place: then nothing up to its time runs", () => {
    const now = 1_798_000_000_000;
    const number = (i: number) => toBase64Url(new Uint8Array(Uint32Array.of(i, 0, 0, 0).buffer));
    const numbers = new RequestNumbers();
    for (let i = 0; i <= REQUEST_NUMBERS_MAX; i += 1) {
      expect(numbers.take(String(now + 600_000), number(i), now)).toBe("clock_differs");
    }
    const then = now + 600_000;
    expect(numbers.take(String(then), number(REQUEST_NUMBERS_MAX), then)).toBe("clock_differs");
    expect(numbers.take(String(then), number(0), then)).toBe("clock_differs");
    expect(numbers.take(String(then + CLOCK_WINDOW_MS + 1), number(1), then + CLOCK_WINDOW_MS + 1)).toBeUndefined();
  });

  test("one that is known already and comes again to a full memory takes nothing away from the others", () => {
    const now = 1_798_000_000_000;
    const number = (i: number) => toBase64Url(new Uint8Array(Uint32Array.of(i, 0, 0, 0).buffer));
    const numbers = new RequestNumbers();
    const day = String(now + 86_400_000);
    expect(numbers.take(day, number(0), now)).toBe("clock_differs");
    for (let i = 1; i < REQUEST_NUMBERS_MAX; i += 1) {
      expect(numbers.take(String(now), number(i), now)).toBeUndefined();
    }
    expect(numbers.take(day, number(0), now)).toBe("clock_differs");
    const later = now + CLOCK_WINDOW_MS + 1;
    expect(numbers.take(String(later), number(REQUEST_NUMBERS_MAX), later)).toBeUndefined();
  });

  test("two are not remembered, as the record says: a GET, and what came to a full memory", () => {
    const now = 1_798_000_000_000;
    const [{ door: number }] = vectors.answers as [Answer];
    const early = new RequestNumbers();
    for (let i = 0; i < REQUEST_NUMBERS_MAX + 1; i += 1) {
      expect(early.take(String(now + 70_000), String(i), now, true)).toBe("clock_differs");
    }
    expect(early.take(String(now + 70_000), number, now, true)).toBe("clock_differs");
    expect(early.take(String(now + 70_000), number, now + 15_000, true)).toBeUndefined();
    expect(early.take(String(now + 70_000), number, now + 15_000, true)).toBe("request_repeated");
    const full = new RequestNumbers();
    for (let i = 0; i < REQUEST_NUMBERS_MAX; i += 1) {
      full.take(String(now - 50_000), String(i), now);
    }
    expect(full.take(String(now + 30_000), number, now)).toBe("too_many_requests");
    expect(full.take(String(now + 30_000), number, now + CLOCK_WINDOW_MS)).toBe("too_many_requests");
    expect(full.take(String(now + 30_000), number, now + CLOCK_WINDOW_MS + 1)).toBeUndefined();
  });

  test("an answer comes from the door that was asked, or says that it is another", () => {
    const fits = [true, false, true, false, true, false, false, false, true, true, false, false, false, false, false];
    expect(vectors.doors.map((d) => d.fits)).toEqual(fits);
    for (const d of vectors.doors) {
      expect(answerDoorFits(d.asked, d.answered, "code" in d ? d.code : undefined)).toBe(d.fits);
    }
  });
});

/** The other implementation in this runtime: WebCrypto opens what node:crypto sealed, by the record's words alone. */
async function openWithWebCrypto(oneOffKey: string, text: string, sent: Uint8Array, index = 0): Promise<string> {
  const { subtle } = crypto;
  const raw = Buffer.from(keys.machineAgree.publicKey, "base64url");
  const [x, y] = [raw.subarray(1, 33), raw.subarray(33)].map((part) => part.toString("base64url"));
  const curve = { name: "ECDH", namedCurve: "P-256" };
  const machine = await subtle.importKey("jwk", { kty: "EC", crv: "P-256", d: keys.machineAgree.privateKey, x, y }, curve, false, ["deriveBits"]);
  const point = Buffer.from(oneOffKey, "base64url");
  const oneOff = await subtle.importKey("raw", point, curve, false, []);
  const shared = await subtle.importKey("raw", await subtle.deriveBits({ name: "ECDH", public: oneOff }, machine, 256), "HKDF", false, ["deriveBits"]);
  const info = new TextEncoder().encode(text);
  const derived = Buffer.from(await subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: Buffer.concat([point, raw]), info }, shared, 352));
  const key = await subtle.importKey("raw", derived.subarray(0, 32), "AES-GCM", false, ["decrypt"]);
  const iv = Buffer.from(derived.subarray(32));
  iv.writeBigUInt64BE(iv.readBigUInt64BE(4) ^ BigInt(index), 4);
  return Buffer.from(await subtle.decrypt({ name: "AES-GCM", iv, additionalData: info, tagLength: 128 }, key, sent as Uint8Array<ArrayBuffer>)).toString("utf8");
}

const text = (body: Uint8Array | undefined) => body && Buffer.from(body).toString("utf8");

describe("a sealed body", () => {
  const open = (seal: Seal) => openBody(atMonadd(seal.oneOffKey), seal, bytes(seal.sentBody));

  test.each(byName(vectors.seals))("%s", async (_name, seal) => {
    expect(requestSealText(seal)).toBe(seal.sealText);
    expect(seal.sealText).toBe(
      ["monad-app-seal-v1", seal.method, seal.target, seal.address, seal.machineId, seal.deviceId, seal.door, seal.time, seal.number].join("\n"),
    );
    const { oneOffKey, exchange } = onPhone(seal);
    expect(oneOffKey).toBe(seal.oneOffKey);
    expect([toBase64Url(exchange.secret), toBase64Url(exchange.salt)]).toEqual([seal.sharedSecret, seal.salt]);
    expect(atMonadd(oneOffKey)).toEqual(exchange);
    expect(toBase64Url(sealBody(exchange, seal, utf8(seal.body)))).toBe(seal.sentBody);
    expect(bytes(seal.sentBody).length).toBe(utf8(seal.body).length + SEAL_OVERHEAD_BYTES);
    expect(text(open(seal))).toBe(seal.body);
    expect(await openWithWebCrypto(seal.oneOffKey, seal.sealText, bytes(seal.sentBody))).toBe(seal.body);
    expect(vectors.requests.find((r) => r.name === seal.name)).toMatchObject({ sentBody: seal.sentBody, oneOffKey: seal.oneOffKey });
  });

  test("one of them has a shared secret that begins with a zero byte", () => {
    expect(vectors.seals.map((seal) => bytes(seal.sharedSecret).length)).toEqual([32, 32, 32, 32, 32, 32]);
    expect(vectors.seals.filter((seal) => bytes(seal.sharedSecret)[0] === 0)).toHaveLength(1);
  });

  test.each(byName(vectors.wrongSeals))("does not open with %s", (_name, wrong) => {
    expect(wrong.refusedBy).toBe("seal");
    expect(open(changed(vectors.seals, wrong))).toBeUndefined();
  });

  test("opens for no other machine", () => {
    const seal = vectors.seals[0] as Seal;
    for (const key of [keys.other, keys.machineSign]) {
      expect(openBody(machineExchange(seal.oneOffKey, privateKeyObject(key)), seal, bytes(seal.sentBody))).toBeUndefined();
    }
  });

  test("has a one-off key of its own each time, and holds something", () => {
    const seal = vectors.seals[0] as Seal;
    const [one, two] = [1, 2].map(() => phoneExchange(keys.machineAgree.publicKey)) as [ReturnType<typeof phoneExchange>, ReturnType<typeof phoneExchange>];
    expect(one.oneOffKey).not.toBe(two.oneOffKey);
    for (const { oneOffKey, exchange } of [one, two]) {
      expect(text(openBody(atMonadd(oneOffKey), seal, sealBody(exchange, seal, utf8(seal.body))))).toBe(seal.body);
    }
    expect(() => sealBody(one.exchange, seal, new Uint8Array(0))).toThrow();
    expect(() => machineExchange("", privateKeyObject(keys.machineAgree))).toThrow();
  });

  test("goes with the longest target and address there are, and a large body", () => {
    const address = `https://${"a.".repeat(126)}a:65535`;
    const fields = { ...(vectors.seals[0] as Seal), method: "A".repeat(16), target: `/${"a".repeat(TARGET_MAX_BYTES - 1)}`, address };
    expect(requestSealText(fields).length).toBeLessThanOrEqual(1024);
    const body = new Uint8Array(2 * 1024 * 1024).fill(0x61);
    const { oneOffKey, exchange } = phoneExchange(keys.machineAgree.publicKey);
    expect(openBody(atMonadd(oneOffKey), fields, sealBody(exchange, fields, body))).toEqual(body);
  });
});

describe("the approval key's signature on such a request", () => {
  const ofApproval = (a: (typeof vectors.approvals)[number]) => verdict(keys.approval.publicKey, () => appSignedText(a), a.signature);

  test.each(byName(vectors.approvals))("%s", (name, a) => {
    const seal = vectors.seals.find((s) => s.name === name) as Seal;
    const request = vectors.requests.find((r) => r.name === name) as Request;
    expect(a.bodySha256).toBe(sha256Hex(utf8(seal.body)));
    expect([request.approvalNonce, request.approvalSignature]).toEqual([a.nonce, a.signature]);
    expect(appSignedText(a)).toBe(a.text);
    expect(ofApproval(a)).toBe("ok");
    // Nothing in it changes when the request is signed and sealed again.
    for (const once of [seal.door, seal.time, seal.number, seal.oneOffKey]) {
      expect(a.text).not.toContain(once);
    }
  });

  test.each(byName(vectors.wrongApprovals))("refuses %s", (_name, wrong) => {
    expect(ofApproval(changed(vectors.approvals, wrong))).toBe(wrong.refusedBy);
  });
});

describe("an answer", () => {
  test.each(byName(vectors.answers))("%s", async (_name, a) => {
    expect(sha256Hex(bytes(a.sentBody))).toBe(a.bodySha256);
    expect(answerProofText(a, bytes(a.sentBody))).toBe(a.text);
    const lines = [a.deviceId, a.door, a.number, a.answerNumber, a.status];
    expect(a.text).toBe(["monad-app-res-v1", ...lines, a.bodySha256].join("\n"));
    expect(a.sealText).toBe(["monad-app-res-seal-v1", ...lines].join("\n"));
    expect(answerSealText(a)).toBe(a.sealText);
    expect(ofAnswer(a)).toBe("ok");
    const code = a.status >= 400 ? JSON.parse(a.body).error.code : undefined;
    expect(answerDoorFits(a.asked, a.door, code)).toBe(true);
    if (a.body === "") {
      expect(a.sentBody).toBe("");
      expect(() => sealAnswer(atMonadd(a.oneOffKey), a, new Uint8Array(0))).toThrow();
      return;
    }
    expect(toBase64Url(sealAnswer(atMonadd(a.oneOffKey), a, utf8(a.body)))).toBe(a.sentBody);
    expect(text(openAnswer(onPhone(a).exchange, a, bytes(a.sentBody)))).toBe(a.body);
    expect(await openWithWebCrypto(a.oneOffKey, a.sealText, bytes(a.sentBody))).toBe(a.body);
  });

  test.each(byName(vectors.wrongAnswers))("refuses %s", (_name, wrong) => {
    expect(ofAnswer(changed(vectors.answers, wrong))).toBe(wrong.refusedBy);
  });

  test.each(byName(vectors.wrongAnswerSeals))("does not open with %s", (_name, wrong) => {
    const a = changed(vectors.answers, wrong);
    expect(wrong.refusedBy).toBe("seal");
    expect(openAnswer(atMonadd(a.oneOffKey), a, bytes(a.sentBody))).toBeUndefined();
  });

  test("two answers to the same bytes never share a key: the number of each is its own", () => {
    // Whoever holds the port can send a request again and gets request_repeated, whose words he knows. Under one key
    // and IV they would give him the first bytes of the first answer.
    const [first, second] = ["200", "the second answer to the same bytes"].map((name) => vectors.answers.find((a) => a.name === name)) as [Answer, Answer];
    expect([first.number, first.oneOffKey]).toEqual([second.number, second.oneOffKey]);
    expect(first.answerNumber).not.toBe(second.answerNumber);
    expect(first.aesKey).not.toBe(second.aesKey);
    const sealed = vectors.answers.filter((a) => a.sentBody !== "");
    expect(new Set(sealed.map((a) => a.aesKey)).size).toBe(sealed.length);
    const keystream = bytes(second.sentBody).map((byte, i) => byte ^ (utf8(second.body)[i] ?? 0));
    const guess = bytes(first.sentBody).subarray(0, 20).map((byte, i) => byte ^ (keystream[i] as number));
    expect(Buffer.from(guess).toString("latin1")).not.toBe(first.body.slice(0, 20));
  });

  test("holds at most 32 MiB, and so does an event: the phone reads that much before it can check anything", () => {
    expect(vectors.limits).toMatchObject({ plain: 33_554_432, sealedAnswer: 33_554_448, sealedEvent: 44_739_272, firstEvent: 185 });
    const most = new Uint8Array(ANSWER_MAX_BYTES).fill(0x61);
    const { oneOffKey, exchange } = phoneExchange(keys.machineAgree.publicKey);
    const fields = vectors.answers[0] as Answer;
    const sent = sealAnswer(atMonadd(oneOffKey), fields, most);
    expect(sent.length).toBe(vectors.limits.sealedAnswer);
    expect(openAnswer(exchange, fields, sent)?.length).toBe(ANSWER_MAX_BYTES);
    expect(() => sealAnswer(atMonadd(oneOffKey), fields, new Uint8Array(ANSWER_MAX_BYTES + 1))).toThrow();

    const seal = streamSealer(atMonadd(oneOffKey), fields);
    // Counted in bytes, not in characters.
    expect(() => seal(`${"\u00fc".repeat(ANSWER_MAX_BYTES / 2)}a`)).toThrow();
    expect(() => seal("")).toThrow();
    // Neither was sent, so neither has a place in the count.
    const event = seal("\u00fc".repeat(ANSWER_MAX_BYTES / 2));
    expect(event.length).toBe(vectors.limits.sealedEvent);
    expect(streamOpener(exchange, fields)(event)?.length).toBe(ANSWER_MAX_BYTES / 2);
  });

  test("a refusal in the vectors says what monadd would say", () => {
    for (const [name, code] of [
      ["the refusal that names a new door", "door_changed"],
      ["the second answer to the same bytes", "request_repeated"],
    ] as const) {
      const answer = vectors.answers.find((a) => a.name === name) as Answer;
      expect(JSON.parse(answer.body).error).toEqual({ code, message: PROOF_ERRORS[code].message });
      expect(answer.status).toBe(PROOF_ERRORS[code].status);
    }
  });
});

describe("a stream", () => {
  const [stream] = vectors.streams as [Stream];

  test("its proof, and its first event to the byte", () => {
    expect(streamProofText(stream)).toBe(stream.text);
    const lines = [stream.deviceId, stream.door, stream.number, stream.answerNumber, "200"];
    expect(stream.text).toBe(["monad-app-res-v1", ...lines, "stream"].join("\n"));
    expect(stream.sealText).toBe(["monad-app-res-seal-v1", ...lines].join("\n"));
    expect(ofStream(stream)).toBe("ok");
    const { door, answerNumber: answer, proof, firstEvent } = stream;
    expect(firstEvent).toBe(`event: proof\ndata: {"door":"${door}","answer":"${answer}","proof":"${proof}"}\n\n`);
    expect(streamProofEvent({ proof, answer, door })).toBe(firstEvent);
    expect(parseStreamProofEvent(firstEvent)).toEqual({ door, answer, proof });
  });

  test.each(byName(vectors.wrongStreams))("refuses %s", (_name, wrong) => {
    expect(ofStream(changed(vectors.streams, wrong))).toBe(wrong.refusedBy);
  });

  test.each(byName(vectors.wrongFirstEvents))("does not begin with %s", (_name, { event }) => {
    expect(parseStreamProofEvent(event)).toBeUndefined();
  });

  test("its events, each sealed in its place", async () => {
    const seal = streamSealer(atMonadd(stream.oneOffKey), stream);
    const open = streamOpener(onPhone(stream).exchange, stream);
    expect(stream.events.map((e) => e.index)).toEqual([0, 1, 2]);
    expect(stream.events[0]?.iv).toBe(stream.aesIv);
    for (const { index, event, sent } of stream.events) {
      expect(seal(event)).toBe(sent);
      expect(open(sent)).toBe(event);
      expect(await openWithWebCrypto(stream.oneOffKey, stream.sealText, bytes(sent.slice(6, -2)), index)).toBe(event);
    }
  });

  test.each(byName(vectors.wrongStreamEvents))("ends with %s", (_name, wrong) => {
    const open = streamOpener(onPhone(stream).exchange, stream);
    const opened = wrong.sent.map(open);
    expect(opened.map((event) => event !== undefined)).toEqual(wrong.sent.map((_, i) => i < wrong.opens));
    // Nor does the right one, once something was wrong.
    expect(open(stream.events[wrong.opens]?.sent ?? "")).toBeUndefined();
  });

  test("the examples with six other bytes in front hold a right seal, in its place", () => {
    const others = vectors.wrongStreamEvents.filter((wrong) => wrong.name.endsWith("in its first six bytes"));
    expect(others.map((wrong) => wrong.sent[1]?.slice(0, 6))).toEqual(["id: 1\n", ": abcd", "Data: ", "data:\t"]);
    for (const { sent } of others) {
      const open = streamOpener(onPhone(stream).exchange, stream);
      expect(sent.map((piece) => open(`data: ${piece.slice(6)}`))).toEqual(stream.events.map((e) => e.event));
    }
  });

  test("counts in 8 bytes, big-endian, as the examples from far behind say", async () => {
    expect(stream.laterEvents.map((e) => e.index)).toEqual([255, 256, 65_536, 4_294_967_296]);
    for (const { index, event, sent } of stream.laterEvents) {
      expect(await openWithWebCrypto(stream.oneOffKey, stream.sealText, bytes(sent.slice(6, -2)), index)).toBe(event);
    }
    const later = new Map(stream.laterEvents.map((e) => [e.index, e]));
    const seal = streamSealer(atMonadd(stream.oneOffKey), stream);
    const open = streamOpener(onPhone(stream).exchange, stream);
    let compared = 0;
    for (let index = 0; index <= 65_536; index += 1) {
      const sent = seal(": keepalive\n\n");
      const example = later.get(index);
      if (open(sent) !== ": keepalive\n\n" || (example && example.sent !== sent)) {
        throw new Error(`event ${index}`);
      }
      compared += example ? 1 : 0;
    }
    expect(compared).toBe(3);
  });

  test("counts past one byte, and two streams of one request have other keys", () => {
    const second = vectors.answers.find((a) => a.name === "the second answer to the same bytes") as Answer;
    const fields = { ...stream, answerNumber: second.answerNumber };
    const seal = streamSealer(atMonadd(stream.oneOffKey), fields);
    const open = streamOpener(onPhone(stream).exchange, fields);
    const seen = new Set(stream.events.map((e) => e.sent));
    for (let i = 0; i < 70_000; i += 1) {
      const sent = seal(": keepalive\n\n");
      if (open(sent) === undefined || seen.has(sent)) {
        throw new Error(`event ${i}`);
      }
      seen.add(sent);
    }
  });

  test("a piece has nothing behind its empty line, the first one neither", () => {
    const [first] = stream.events;
    for (const more of [": x\n\n", "id: 9", "\n"]) {
      expect(parseStreamProofEvent(`${stream.firstEvent}${more}`)).toBeUndefined();
      expect(streamOpener(onPhone(stream).exchange, stream)(`${first?.sent}${more}`)).toBeUndefined();
    }
  });

  test.each(byName(vectors.wrongStreamEvents))("ends in the same place when the phone splits the bytes itself: %s", (_name, wrong) => {
    // Every piece between two empty lines goes to the opener as it is, and the first that does not open ends the stream.
    const pieces = wrong.sent.join("").split("\n\n").slice(0, -1);
    const open = streamOpener(onPhone(stream).exchange, stream);
    let opens = 0;
    while (opens < pieces.length && open(`${pieces[opens]}\n\n`) !== undefined) {
      opens += 1;
    }
    expect(opens).toBe(wrong.opens);
  });
});

describe("somebody who passes everything on, having held the port before monadd did", () => {
  const { privateKey, publicKey } = keys.request;
  const [request] = vectors.requests.filter((r) => r.name === "without a body") as [Request];
  const secret = '{"sessions":[{"title":"a private title"}]}';

  /** monadd: checks the proof and answers, sealed to whoever made the request. */
  function monadd(r: Request) {
    if (ofRequest(r) !== "ok") {
      return undefined;
    }
    const fields: AnswerFields = { deviceId: r.deviceId, door: r.door, number: r.number, answerNumber: toBase64Url(crypto.getRandomValues(new Uint8Array(16))), status: 200 };
    const sent = sealAnswer(atMonadd(r.oneOffKey), fields, utf8(secret));
    return { fields, sent, proof: signProof(privateKeyObject(keys.machineSign), answerProofText(fields, sent)) };
  }

  test("reads no answer, and cannot have one sealed to himself", () => {
    const phone = phoneExchange(keys.machineAgree.publicKey);
    const made = { ...request, oneOffKey: phone.oneOffKey };
    const right = { ...made, proof: signProof(privateKeyObject({ privateKey, publicKey }), requestProofText(made)) };
    const answer = monadd(right);
    if (!answer) {
      throw new Error("monadd refuses the phone's own request");
    }
    expect(Buffer.from(answer.sent).includes("private")).toBe(false);
    const his = phoneExchange(keys.machineAgree.publicKey);
    expect(openAnswer(his.exchange, answer.fields, answer.sent)).toBeUndefined();
    expect(monadd({ ...right, oneOffKey: his.oneOffKey })).toBeUndefined();
    expect(text(openAnswer(phone.exchange, answer.fields, answer.sent))).toBe(secret);
  });

  test("gets nothing through when a changed link sent the phone to an address of his", () => {
    const pair = vectors.requests.find((r) => r.name === "the first request of a pairing") as Request;
    const link = vectors.links[0] as (typeof vectors.links)[number];
    const changedLink = parseProofPairingLink(link.link.replace(link.address, "https://relay.tail0000ab.example.ts.net:7443")) as ProofPairingLink;
    // Everything but the address is the computer's own, so the six digits would be the same on both sides.
    expect({ ...changedLink, address: link.address }).toEqual({ ...link, name: undefined, link: undefined } as unknown as ProofPairingLink);
    const phone = phoneExchange(changedLink.agreeKey);
    const fields = { ...pair, address: changedLink.address };
    const sent = sealBody(phone.exchange, fields, utf8("the secret and the phone's keys"));
    // monadd knows its own address and no other, whatever Host says.
    expect(openBody(atMonadd(phone.oneOffKey), pair, sent)).toBeUndefined();
    expect(text(openBody(atMonadd(phone.oneOffKey), fields, sent))).toContain("secret");
  });
});

test("no two kinds of text are the same bytes, whatever their fields", () => {
  const request = vectors.requests[1] as Request;
  const answer: AnswerFields = { ...(vectors.answers[1] as Answer), status: 200 };
  const nothing = new Uint8Array(0);
  const texts = [
    requestProofText(request),
    requestSealText(request),
    answerProofText(answer, nothing),
    answerSealText(answer),
    streamProofText(answer),
    appSignedText({ ...request, subjectId: request.deviceId, nonce: (vectors.links[0] as ProofPairingLink).secret, bodySha256: sha256Hex(nothing) }),
  ];
  expect(new Set(texts).size).toBe(6);
  // The first line says which text it is; the last says it of an answer and a stream, which share theirs.
  expect(new Set(texts.map((made) => made.split("\n")[0])).size).toBe(5);
});

describe("the pairing link", () => {
  test.each(byName(vectors.links))("%s", (_name, c) => {
    const { name: _, link, ...fields } = c;
    expect(proofPairingLink(fields)).toBe(link);
    expect(parseProofPairingLink(link)).toEqual(fields);
    expect(new URL(c.address).hostname).toHaveLength(60);
    expect(link).toHaveLength(309);
    // One key of each kind, so that both ways to expand a compressed key are tried.
    expect(["k", "a"].map((name) => bytes(new URLSearchParams(link.split("?")[1]).get(name) as string)[0])).toEqual([2, 3]);
  });

  test.each(byName(vectors.wrongLinks))("refuses %s", (_name, c) => {
    expect(parseProofPairingLink(c.link)).toBeUndefined();
  });

  test.each(vectors.addresses.wrong.map(({ value, reason }) => [value, reason]))("refuses the address %j: %s", (address) => {
    const { link, address: right } = vectors.links[0] as (typeof vectors.links)[number];
    expect(parseProofPairingLink(link.replace(right, () => address))).toBeUndefined();
  });

  test("reads the same with an address of test mode, which no phone takes outside it", () => {
    const { name: _, link: __, ...fields } = vectors.links[0] as (typeof vectors.links)[number];
    const made = { ...fields, address: "https://monad-test.example:7443" };
    expect(parseProofPairingLink(proofPairingLink(made))).toEqual(made);
    expect([fields, made].map(({ address }) => TailnetAddressSchema.safeParse(address).success)).toEqual([true, false]);
  });

  test("takes every id of its form, and no other", () => {
    const { link, pairingId } = vectors.links[0] as (typeof vectors.links)[number];
    for (const id of vectors.ids.right) {
      expect(parseProofPairingLink(link.replace(pairingId, id))?.pairingId).toBe(id);
    }
    for (const { value } of vectors.ids.wrong) {
      expect(parseProofPairingLink(link.replace(pairingId, () => value))).toBeUndefined();
    }
  });

  test("is not made of fields that do not read back", () => {
    const { name: _, link: __, ...fields } = vectors.links[0] as (typeof vectors.links)[number];
    for (const change of [{ address: "https://[::1]:7443" }, { address: "https://1:7443" }, { secret: "short" }, { agreeKey: fields.signKey }, { signKey: "x" }]) {
      expect(() => proofPairingLink({ ...fields, ...change })).toThrow();
    }
  });
});

describe("the link with home addresses (pairing-examples.json)", () => {
  const examples = JSON.parse(readFileSync(new URL("../src/pairing-examples.json", import.meta.url), "utf8")) as {
    links: Array<{ name: string; pasted: boolean; link: string; fields: ProofPairingLink }>;
    wrongLinks: Array<{ name: string; link: string }>;
    testModeLinks: Array<{ name: string; link: string }>;
    phone: { approvalKey: string; requestKey: string; reveal: string };
    random: string;
    digits: string;
    done: string;
    proofText: RequestFields & { oneOffKey: string; approvalNonce: string; approvalSignature: string; bodySha256: string; text: string };
    requests: Array<{ target: string; body: unknown; answer: unknown }>;
    ways: Array<{ ways: unknown[] }>;
  };
  const [, , atHome] = examples.links;
  /** What a Release build of the app asks of a link besides its form (record 0023, "Pairing at home"). monadd outside test mode makes no other. */
  const outsideTestMode = ({ address, home }: ProofPairingLink): boolean =>
    (TailnetAddressSchema.safeParse(address).success || address === NO_TAILNET_ADDRESS) && !home?.hosts.some((host) => host.startsWith("127."));

  test.each(byName(examples.links))("%s", (_name, { link, pasted, fields }) => {
    expect(proofPairingLink(fields)).toBe(link);
    expect(parseProofPairingLink(link)).toEqual(fields);
    // The version is what an app sees first: it says which link a person may paste, and an app that reads v2 alone refuses the other.
    expect(link.startsWith(PROOF_LINK_PREFIX)).toBe(pasted);
    expect(link.startsWith(HOME_LINK_PREFIX)).toBe(!pasted);
    expect(outsideTestMode(fields)).toBe(true);
  });

  test.each(byName(examples.wrongLinks))("refuses %s", (_name, { link }) => {
    expect(parseProofPairingLink(link)).toBeUndefined();
  });

  test.each(byName(examples.testModeLinks))("has the form, and is for test mode only: %s", (_name, { link }) => {
    const fields = parseProofPairingLink(link) as ProofPairingLink;
    expect(fields).toBeDefined();
    expect(outsideTestMode(fields)).toBe(false);
  });

  test("is not made of fields that do not read back", () => {
    const { home, ...without } = atHome?.fields as Required<ProofPairingLink>;
    expect(() => proofPairingLink(without)).toThrow();
    for (const change of [{ hosts: [] }, { hosts: ["203.0.113.5"] }, { hosts: ["build-box.local"] }, { hosts: [...home.hosts, "10.0.0.8", "10.0.0.9"] }, { port: 0 }, { port: 65_536 }]) {
      expect(() => proofPairingLink({ ...without, home: { ...home, ...change } })).toThrow();
    }
  });

  test("its address for a computer without Tailscale is one to sign, and none to go to", () => {
    expect(atHome?.fields.address).toBe(NO_TAILNET_ADDRESS);
    expect(ProofAddressSchema.safeParse(NO_TAILNET_ADDRESS).success).toBe(true);
    expect(TailnetAddressSchema.safeParse(NO_TAILNET_ADDRESS).success).toBe(false);
    const { text, ...fields } = examples.proofText;
    expect(requestProofText(fields)).toBe(text);
    expect(text.split("\n")[3]).toBe(NO_TAILNET_ADDRESS);
  });

  test("the pairing's bodies, answers, digits and ways are those of the schemas", () => {
    const { fields } = atHome as (typeof examples.links)[number];
    const { phone, random } = examples;
    expect(proofPairingDigits({ ...fields, ...phone, random })).toBe(examples.digits);
    expect(proofPairingDoneDigits({ ...fields, ...phone, random })).toBe(examples.done);
    const [first, ...rest] = examples.requests;
    expect(ProofPairRequestSchema.parse(first?.body)).toEqual(first?.body as never);
    expect(ProofPairRequestSchema.parse(first?.body)).toMatchObject({ commit: pairingCommit(phone.reveal), secret: fields.secret });
    for (const { body, answer } of rest) {
      expect(ProofPairTokenRequestSchema.parse(body)).toEqual(body as never);
      expect(ProofPairTokenResponseSchema.parse(answer)).toEqual(answer as never);
    }
    for (const { ways } of examples.ways) {
      expect<unknown[]>(ways.map((way) => WaySchema.parse(way))).toEqual(ways);
    }
  });
});

describe("the number that the phone fixes before it has seen monadd's", () => {
  /** What monadd does with a reveal: its form, and whether it is the one of the commit that took the pairing. */
  function ofCommit({ reveal, commit }: { reveal: string; commit: string }): "ok" | Refusal {
    const pair = JSON.parse(vectors.seals.find((s) => s.target === "/app/v1/pair")?.body ?? "{}");
    const { pairingId } = pair;
    if (!ProofPairRequestSchema.safeParse({ ...pair, commit }).success || !ProofPairTokenRequestSchema.safeParse({ pairingId, reveal }).success) {
      return "form";
    }
    return pairingCommit(reveal) === commit ? "ok" : "commit";
  }

  test.each(byName(vectors.commits))("%s", (_name, c) => {
    expect(ofCommit(c)).toBe("ok");
    const made = Buffer.concat([Buffer.from("monad-pair-commit-v1\0"), bytes(c.reveal)]);
    expect(made).toHaveLength(53);
    expect(c.commit).toBe(sha256Hex(made));
  });

  test.each(byName(vectors.wrongCommits))("refuses %s", (_name, wrong) => {
    expect(ofCommit(changed(vectors.commits, wrong))).toBe(wrong.refusedBy);
  });

  test("is made of the 32 bytes and of nothing else", () => {
    for (const bad of ["", "x", toBase64Url(new Uint8Array(31)), `${toBase64Url(new Uint8Array(32))}=`]) {
      expect(() => pairingCommit(bad)).toThrow();
    }
  });
});

describe("the six digits, and the four after them", () => {
  test.each(byName(vectors.digits))("%s", (_name, c) => {
    expect(proofPairingDigits(c)).toBe(c.digits);
    expect(proofPairingDoneDigits(c)).toBe(c.done);
    expect(c.digits).toMatch(/^\d{6}$/);
    expect(c.done).toMatch(/^\d{4}$/);
    const parts = [c.secret, c.approvalKey, c.requestKey, c.signKey, c.agreeKey, c.reveal, c.random];
    const all = Buffer.concat(parts.flatMap((part) => [Buffer.of(0), bytes(part)]));
    expect(all).toHaveLength(3 * 33 + 4 * 66);
    const number = (domain: string) => Number(`0x${sha256Hex(Buffer.concat([Buffer.from(domain), all])).slice(0, 8)}`);
    expect(String(number("monad-pair-v3") % 1_000_000).padStart(6, "0")).toBe(c.digits);
    expect(String(number("monad-pair-done-v1") % 10_000).padStart(4, "0")).toBe(c.done);
  });

  test("change with the secret, with each of the four keys, with each side's number and with their places", () => {
    for (const field of ["digits", "done"] as const) {
      expect(new Set(vectors.digits.map((c) => c[field])).size).toBe(vectors.digits.length);
      expect(vectors.digits.some((c) => c[field].startsWith("0"))).toBe(true);
    }
  });

  test.each(byName(vectors.wrongDone))("the four are not %s", (_name, wrong) => {
    const c = changed(vectors.digits, wrong);
    expect(wrong.refusedBy).toBe("done");
    expect(c.digits.endsWith(c.done)).toBe(true);
    expect(proofPairingDoneDigits(c)).not.toBe(c.done);
  });

  test.each(byName(vectors.wrongDigits))("are not made with %s", (_name, wrong) => {
    const c: PairingDigitsFields = changed(vectors.digits, wrong);
    expect(() => proofPairingDigits(c)).toThrow();
    expect(() => proofPairingDoneDigits(c)).toThrow();
  });

  test("the examples of a pairing give them: the link, both requests and both answers belong together", () => {
    const body = (of: readonly { name: string; body: string }[], name: string) => JSON.parse(of.find((c) => c.name === name)?.body ?? "{}");
    const { secret, signKey, agreeKey, pairingId } = vectors.links[0] as ProofPairingLink;
    const pair = ProofPairRequestSchema.parse(body(vectors.seals, "the first request of a pairing"));
    const { random } = ProofPairResponseSchema.parse(body(vectors.answers, "to the first request of a pairing"));
    for (const name of ["how a pairing stands, asked without the approval key", "the request that makes the device"]) {
      const { reveal, ...asked } = ProofPairTokenRequestSchema.parse(body(vectors.seals, name));
      expect([asked.pairingId, pair.pairingId, pair.secret]).toEqual([pairingId, pairingId, secret]);
      expect(pairingCommit(reveal)).toBe(pair.commit);
      const { approvalKey, requestKey } = pair;
      const fields = { secret, approvalKey, requestKey, signKey, agreeKey, reveal, random };
      expect([proofPairingDigits(fields), proofPairingDoneDigits(fields)]).toEqual([vectors.digits[0]?.digits as string, vectors.digits[0]?.done as string]);
    }
  });
});

describe("JSON", () => {
  const pair = JSON.parse(vectors.seals.find((s) => s.target === "/app/v1/pair")?.body ?? "{}");

  test("the first request of a pairing", () => {
    expect(ProofPairRequestSchema.parse(pair)).toEqual(pair);
    expect(Object.keys(pair)).toEqual(["pairingId", "secret", "name", "approvalKey", "requestKey", "keyKind", "commit"]);
    expect(ProofPairRequestSchema.safeParse({ ...pair, requestKey: pair.approvalKey }).success).toBe(false);
    for (const field of Object.keys(pair)) {
      expect(ProofPairRequestSchema.safeParse({ ...pair, [field]: undefined }).success).toBe(false);
    }
    expect(ProofPairRequestSchema.parse({ ...pair, name: "  Test   phone " }).name).toBe("Test phone");
    for (const wrong of [
      { admin: true },
      { pairingId: pair.pairingId.toUpperCase() },
      { keyKind: "hardware" },
      { approvalKey: fileKeys.invalid[0]?.value },
      { requestKey: fileKeys.invalid[0]?.value },
      { secret: toBase64Url(new Uint8Array(16)) },
    ]) {
      expect({ wrong, ok: ProofPairRequestSchema.safeParse({ ...pair, ...wrong }).success }).toEqual({ wrong, ok: false });
    }
    // One of the machine's own keys in it has a right form; monadd asks this before it computes the digits.
    const { signKey, agreeKey } = vectors.links[0] as ProofPairingLink;
    const { approvalKey, requestKey } = pair;
    expect(PairingKeysSchema.safeParse({ approvalKey, requestKey, signKey, agreeKey }).success).toBe(true);
    expect(PairingKeysSchema.safeParse({ approvalKey: agreeKey, requestKey, signKey, agreeKey }).success).toBe(false);
  });

  test("its answer has monadd's number and nothing for the approval key", () => {
    const answer = JSON.parse(vectors.answers.find((a) => a.name === "to the first request of a pairing")?.body ?? "{}");
    expect(ProofPairResponseSchema.parse(answer)).toEqual(answer);
    const { random } = answer;
    for (const bad of [{ status: "requested" }, { status: "requested", random: random.slice(1) }, { status: "requested", random, nonce: random }]) {
      expect(ProofPairResponseSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("the second request holds the number that the first one fixed", () => {
    const { pairingId } = pair;
    const reveal = vectors.commits[0]?.reveal;
    expect(ProofPairTokenRequestSchema.safeParse({ pairingId, reveal }).success).toBe(true);
    for (const bad of [{ pairingId }, { reveal }, { pairingId, reveal, random: reveal }, { pairingId: pairingId.toUpperCase(), reveal }]) {
      expect(ProofPairTokenRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("its answers: a nonce after the digits and only then, and no token", () => {
    const nonce = vectors.approvals[0]?.nonce;
    const deviceId = Bun.randomUUIDv7();
    for (const answer of [{ status: "waiting" }, { status: "confirmed", nonce }, { status: "paired", deviceId }]) {
      expect(ProofPairTokenResponseSchema.parse(answer)).toEqual(answer as ProofPairTokenResponse);
    }
    for (const bad of [
      { status: "waiting", nonce },
      { status: "confirmed" },
      { status: "paired" },
      { status: "paired", deviceId: deviceId.toUpperCase() },
      { status: "paired", deviceId, token: "mnd_" },
    ]) {
      expect(ProofPairTokenResponseSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("what is sealed in the examples is what monadd takes there", () => {
    const body = (name: string) => JSON.parse(vectors.seals.find((s) => s.name === name)?.body ?? "{}");
    expect(NewPromptSchema.safeParse(body("with a body")).success).toBe(true);
    expect(AnswerSchema.safeParse(body("signed by the approval key too")).success).toBe(true);
    expect(AppSearchRequestSchema.safeParse(body("a body whose shared secret begins with a zero byte")).success).toBe(true);
  });

  test("what is sealed in the answers is what the phone takes there, and no list has a field of its own for the rest", () => {
    const body = (name: string) => JSON.parse(vectors.answers.find((a) => a.name === name)?.body ?? "{}");
    expect(PromptReceiptSchema.safeParse(body("200")).success).toBe(true);
    expect(SearchResponseSchema.safeParse(body("a shared secret that begins with a zero byte")).success).toBe(true);
    expect(SearchResponseSchema.safeParse({ hits: [], more: true }).success).toBe(false);
    expect(QuestionListSchema.safeParse({ questions: [], more: true }).success).toBe(false);
    const standing = ["to a pairing whose digits nobody typed yet", "to a pairing whose digits were right", "to the request that made the device"];
    expect(standing.map((name) => ProofPairTokenResponseSchema.parse(body(name)).status)).toEqual(["waiting", "confirmed", "paired"]);
  });

  test("a search", () => {
    expect(AppSearchRequestSchema.parse({ q: "a/b", limit: 30 })).toEqual({ q: "a/b", limit: 30 });
    for (const bad of [{}, { q: 1 }, { q: "a", limit: 0 }, { q: "a", limit: 101 }, { q: "a", limit: "30" }, { q: "a", x: 1 }]) {
      expect(AppSearchRequestSchema.safeParse(bad).success).toBe(false);
    }
  });

  test("the refusals of the proof are app errors, and so is card_changed", () => {
    expect(APP_ERROR_CODES).toEqual(expect.arrayContaining([...Object.keys(PROOF_ERRORS), "card_changed"]));
    expect(new Set(APP_ERROR_CODES).size).toBe(APP_ERROR_CODES.length);
  });
});
