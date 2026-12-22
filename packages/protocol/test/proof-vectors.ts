import { createCipheriv, createECDH, createHash, createPrivateKey, createPublicKey, diffieHellman, type KeyObject } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import {
  ANSWER_MAX_BYTES,
  ANSWER_PROOF_DOMAIN,
  ANSWER_SEAL_DOMAIN,
  type AnswerFields,
  answerDoorFits,
  answerProofText,
  answerSealText,
  appSignedText,
  CLOCK_WINDOW_MS,
  fromBase64Url,
  NO_APPROVAL,
  PAIRING_COMMIT_DOMAIN,
  type PairingDigitsFields,
  type PairingKeys,
  pairingCommit,
  phoneExchange,
  PROOF_DIGITS_DOMAIN,
  PROOF_DONE_DIGITS_DOMAIN,
  type ProofPairingLink,
  proofFits,
  proofPairingDigits,
  proofPairingDoneDigits,
  proofPairingLink,
  REQUEST_PROOF_DOMAIN,
  REQUEST_SEAL_DOMAIN,
  type RequestFields,
  RequestNumbers,
  requestProofText,
  requestSealText,
  type StreamFields,
  sealAnswer,
  sealBody,
  sha256Hex,
  signProof,
  streamProofEvent,
  streamProofText,
  streamSealer,
  timeFits,
  toBase64Url,
} from "../src/index.ts";

/**
 * Makes the "proof" part of src/app-vectors.json (decision record 0014, "Proof on both sides"):
 *   bun packages/protocol/test/proof-vectors.ts
 * Everything but the signatures comes out the same every time; a signature is random, so one that still fits is kept.
 * app-proof.test.ts makes it all again and compares it with the file.
 */

export const VECTORS_FILE = new URL("../src/app-vectors.json", import.meta.url);

/** Signs `text` with the key, or finds a signature that was made before. */
export type Signer = (key: TestKey, text: string) => string;

export interface TestKey {
  privateKey: string;
  publicKey: string;
}

/** What refuses a wrong example: its form, a signature or a commit that does not fit, a body or four digits that are others, a seal that does not open. */
export type Refusal = "form" | "proof" | "body" | "seal" | "commit" | "done";

export interface Wrong {
  name: string;
  /** The right example that it differs from, in the fields of `change` and nothing else. */
  of: string;
  change: Record<string, string | number>;
  refusedBy: Refusal;
  reason: string;
}

const utf8 = (text: string): Uint8Array => new Uint8Array(Buffer.from(text, "utf8"));
const bytes = (text: string): Uint8Array => fromBase64Url(text) as Uint8Array;
/** `count` bytes that count up from `first`. */
const counting = (first: number, count: number): string => toBase64Url(Uint8Array.from({ length: count }, (_, i) => first + i));

/** A key that anybody can make again from its label, so nobody takes it for a secret one. */
export function testKey(label: string): TestKey {
  const scalar = createHash("sha256").update(`monad test key: ${label}`).digest();
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(scalar);
  return { privateKey: scalar.toString("base64url"), publicKey: (ecdh.getPublicKey() as Buffer).toString("base64url") };
}

export function privateKeyObject(key: TestKey): KeyObject {
  const raw = Buffer.from(key.publicKey, "base64url");
  const [x, y] = [raw.subarray(1, 33), raw.subarray(33)].map((part) => part.toString("base64url"));
  return createPrivateKey({ key: { kty: "EC", crv: "P-256", d: key.privateKey, x, y }, format: "jwk" });
}

function sharedSecret(one: TestKey, other: TestKey): Uint8Array {
  return new Uint8Array(
    diffieHellman({ privateKey: privateKeyObject(one), publicKey: createPublicKey(privateKeyObject(other)) }),
  );
}

const KEYS = {
  approval: testKey("the phone's approval key"),
  request: testKey("the phone's request key"),
  machineSign: testKey("the machine's signing key"),
  machineAgree: testKey("the machine's agree key"),
  other: testKey("somebody else's key"),
};

const MACHINE = "3f2b8c1e-6a4d-4e2f-9b7a-1c5d8e0f2a6b";
const DEVICE = "019b2a4c-5d6e-7f80-9a1b-2c3d4e5f6a7b";
const PAIRING = "9d1c4b2a-7e3f-4a5b-8c6d-0e1f2a3b4c5d";
const SESSION = "019b2a4c-0000-7000-8000-00000000002a";
const QUESTION = "5b0c7d3e-1f2a-4b3c-9d4e-6f7a8b9c0d1e";
const DOOR = counting(0xa0, 16);
const OTHER_DOOR = counting(0xc0, 16);
const TIME = "1798000000000";
const NUMBER = counting(0x00, 16);
const OTHER_NUMBER = counting(0x10, 16);
const THIRD_NUMBER = counting(0x70, 16);
const ANSWER_NUMBER = counting(0x80, 16);
const OTHER_ANSWER_NUMBER = counting(0x90, 16);
const SECRET = counting(0x20, 32);
const APPROVAL_NONCE = counting(0x60, 32);
/** The phone's random number in a pairing, and monadd's. */
const REVEAL = counting(0xd0, 32);
const RANDOM = counting(0xb0, 32);
/** Found by trying: with it the digits begin with a zero. So was the one-off key 13. */
const LEADING_ZERO_SECRET = counting(0x04, 32);
const OTHER_MACHINE = MACHINE.replace(/b$/, "c");
const OTHER_DEVICE = DEVICE.replace(/b$/, "c");
const ADDRESS = "https://a-computer-with-a-rather-long-name.tail0000ab.example.ts.net:7443";
const OTHER_ADDRESS = "https://relay.tail0000ab.example.ts.net:7443";

/** What each request sends. Each has a one-off key of its own; one with a body goes out sealed. */
interface Plain extends RequestFields {
  name: string;
  body: string;
  oneOff: string;
  /** Signed by the approval key too. */
  approved?: true;
}

const base = { address: ADDRESS, machineId: MACHINE, deviceId: DEVICE, door: DOOR, time: TIME, number: NUMBER };
const REQUESTS: Plain[] = [
  { ...base, name: "without a door yet", method: "GET", target: "/app/v1/machine", door: "-", body: "", oneOff: "one-off 3" },
  { ...base, name: "without a body", method: "GET", target: "/app/v1/sessions?limit=50&archived=true", body: "", oneOff: "one-off 4" },
  {
    ...base,
    name: "a query with percent signs",
    method: "GET",
    target: "/app/v1/sessions?cursor=a%2Fb%252Fc%3D%25&limit=2",
    body: "",
    oneOff: "one-off 5",
  },
  { ...base, name: "a POST with an empty body", method: "POST", target: "/app/v1/challenge", body: "", oneOff: "one-off 6" },
  {
    ...base,
    name: "with a body",
    method: "POST",
    target: `/app/v1/sessions/${SESSION}/prompt`,
    body: '{"id":"0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b","text":"Gr\u00fc\u00dfe, \u6771\u4eac \u{1f469}\u200d\u{1f4bb}"}',
    oneOff: "one-off 1",
  },
  {
    ...base,
    name: "a body whose shared secret begins with a zero byte",
    method: "POST",
    target: "/app/v1/search",
    number: OTHER_NUMBER,
    body: '{"q":"100% of a/b","limit":30}',
    oneOff: "one-off 13",
  },
  {
    ...base,
    name: "signed by the approval key too",
    method: "POST",
    target: `/app/v1/sessions/${SESSION}/permissions/${QUESTION}`,
    body: JSON.stringify({ choiceId: "allow-once", cardSha256: sha256Hex("the card") }),
    oneOff: "one-off 7",
    approved: true,
  },
  {
    ...base,
    name: "the first request of a pairing",
    method: "POST",
    target: "/app/v1/pair",
    deviceId: PAIRING,
    door: "-",
    body: JSON.stringify({
      pairingId: PAIRING,
      secret: SECRET,
      name: "Test phone",
      approvalKey: KEYS.approval.publicKey,
      requestKey: KEYS.request.publicKey,
      keyKind: "software",
      commit: pairingCommit(REVEAL),
    }),
    oneOff: "one-off 2",
  },
  {
    ...base,
    name: "how a pairing stands, asked without the approval key",
    method: "POST",
    target: "/app/v1/pair/token",
    deviceId: PAIRING,
    number: OTHER_NUMBER,
    body: JSON.stringify({ pairingId: PAIRING, reveal: REVEAL }),
    oneOff: "one-off 8",
  },
  {
    ...base,
    name: "the request that makes the device",
    method: "POST",
    target: "/app/v1/pair/token",
    deviceId: PAIRING,
    number: THIRD_NUMBER,
    body: JSON.stringify({ pairingId: PAIRING, reveal: REVEAL }),
    oneOff: "one-off 9",
    approved: true,
  },
];

/** The keys of everything that is sealed under `text`, computed here and not by the functions that they check. */
function middle(oneOffLabel: string, text: string) {
  const oneOff = testKey(oneOffLabel);
  const salt = Buffer.concat([bytes(oneOff.publicKey), bytes(KEYS.machineAgree.publicKey)]);
  const shared = sharedSecret(oneOff, KEYS.machineAgree);
  const derived = hkdf(shared, salt, utf8(text), 44);
  return {
    oneOffPrivateKey: oneOff.privateKey,
    oneOffKey: oneOff.publicKey,
    sharedSecret: toBase64Url(shared),
    salt: toBase64Url(salt),
    sealText: text,
    aesKey: toBase64Url(derived.subarray(0, 32)),
    aesIv: toBase64Url(derived.subarray(32)),
  };
}

/** The IV of the `index`th event: the first one, its last 8 bytes XOR the index, big-endian, one byte after the other. */
function ivAt(aesIv: string, index: number): Uint8Array {
  const iv = Uint8Array.from(bytes(aesIv));
  for (let i = 0; i < 8; i += 1) {
    iv[11 - i] = (iv[11 - i] as number) ^ (Math.floor(index / 256 ** i) % 256);
  }
  return iv;
}

/** Sealed here and not by the module, which counts from 0 and seals nothing that is empty. */
function sealedAt(keys: ReturnType<typeof middle>, plain: string, index = 0): string {
  const cipher = createCipheriv("aes-256-gcm", bytes(keys.aesKey), ivAt(keys.aesIv, index)).setAAD(utf8(keys.sealText));
  return toBase64Url(new Uint8Array(Buffer.concat([cipher.update(utf8(plain)), cipher.final(), cipher.getAuthTag()])));
}

const exchangeFor = (oneOffLabel: string) => phoneExchange(KEYS.machineAgree.publicKey, privateKeyObject(testKey(oneOffLabel))).exchange;

function sealed({ name, body, oneOff, approved: _, ...fields }: Plain) {
  const sentBody = body === "" ? "" : toBase64Url(sealBody(exchangeFor(oneOff), fields, utf8(body)));
  return { name, ...fields, body, ...middle(oneOff, requestSealText(fields)), sentBody };
}

/** RFC 5869 written out, so that the middle values in the file do not come from the function that they check. */
function hkdf(secret: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Uint8Array {
  const hmac = (key: Uint8Array, ...parts: Uint8Array[]) =>
    new Uint8Array(new Bun.CryptoHasher("sha256", key).update(Buffer.concat(parts)).digest());
  const extracted = hmac(salt, secret);
  let block: Uint8Array = new Uint8Array(0);
  const blocks: Uint8Array[] = [];
  for (let i = 1; blocks.length * 32 < length; i += 1) {
    block = hmac(extracted, block, info, Uint8Array.of(i));
    blocks.push(block);
  }
  return new Uint8Array(Buffer.concat(blocks).subarray(0, length));
}

const refusal = (code: string, message: string) => JSON.stringify({ error: { code, message } });

interface PlainAnswer extends AnswerFields {
  name: string;
  /** The door that the request named. */
  asked: string;
  body: string;
  /** Of the request that it answers. */
  oneOff: string;
}

const answerBase = { deviceId: DEVICE, asked: DOOR, door: DOOR, number: NUMBER, answerNumber: ANSWER_NUMBER, oneOff: "one-off 1" };
const ANSWERS: PlainAnswer[] = [
  { ...answerBase, name: "200", status: 200, body: '{"id":"0b7a4f6e-2c1d-4e3f-8a9b-5c6d7e8f9a0b","state":"queued"}' },
  { ...answerBase, name: "204", status: 204, body: "" },
  { ...answerBase, name: "200 to a request without a door", asked: "-", status: 200, body: '{"text":"Gr\u00fc\u00dfe"}', oneOff: "one-off 3" },
  {
    ...answerBase,
    name: "a shared secret that begins with a zero byte",
    number: OTHER_NUMBER,
    status: 200,
    body: '{"hits":[]}',
    oneOff: "one-off 13",
  },
  {
    ...answerBase,
    name: "a refusal",
    status: 409,
    body: refusal("card_changed", "The question is not the one that was shown. Look at it again."),
  },
  {
    ...answerBase,
    name: "the refusal that names a new door",
    door: OTHER_DOOR,
    status: 409,
    body: refusal("door_changed", "This computer opened its door again. Sign the request again."),
  },
  {
    ...answerBase,
    name: "the second answer to the same bytes",
    answerNumber: OTHER_ANSWER_NUMBER,
    status: 409,
    body: refusal("request_repeated", "This request came before. Sign it again."),
  },
  {
    ...answerBase,
    name: "to the first request of a pairing",
    deviceId: PAIRING,
    asked: "-",
    status: 200,
    body: JSON.stringify({ status: "requested", random: RANDOM }),
    oneOff: "one-off 2",
  },
  {
    ...answerBase,
    name: "to a pairing whose digits nobody typed yet",
    deviceId: PAIRING,
    number: OTHER_NUMBER,
    status: 200,
    body: JSON.stringify({ status: "waiting" }),
    oneOff: "one-off 8",
  },
  {
    ...answerBase,
    name: "to a pairing whose digits were right",
    deviceId: PAIRING,
    number: counting(0x30, 16),
    status: 200,
    body: JSON.stringify({ status: "confirmed", nonce: APPROVAL_NONCE }),
    oneOff: "one-off 10",
  },
  {
    ...answerBase,
    name: "to the request that made the device",
    deviceId: PAIRING,
    number: THIRD_NUMBER,
    status: 200,
    body: JSON.stringify({ status: "paired", deviceId: DEVICE }),
    oneOff: "one-off 9",
  },
];

const STREAM_EVENTS = [
  `event: hello\ndata: ${JSON.stringify({ machineId: MACHINE, deviceId: DEVICE })}\n\n`,
  ": keepalive\n\n",
  `id: 7\nevent: event\ndata: ${JSON.stringify({ seq: 7, sessionId: SESSION, ts: "2026-12-21T20:00:00.000Z", kind: "prompt", payload: { text: "Gr\u00fc\u00dfe" } })}\n\n`,
];

/** What monadd answers to the same phone with these times and numbers, one after the other, its own clock at `now`. */
const NUMBER_STEPS = [
  { name: "a new number", after: 0, sent: 0, number: NUMBER },
  { name: "the same request again", after: 1, sent: 0, number: NUMBER },
  { name: "the same number with another time", after: 2, sent: 2, number: NUMBER },
  { name: "another number at the same time", after: 3, sent: 0, number: OTHER_NUMBER },
  { name: "the first request again, exactly 60 seconds old", after: CLOCK_WINDOW_MS, sent: 0, number: NUMBER },
  { name: "and a millisecond later", after: CLOCK_WINDOW_MS + 1, sent: 0, number: NUMBER },
  { name: "and once more, after monadd's clock went back", after: 1_000, sent: 0, number: NUMBER },
  { name: "a new request after the clock went back", after: 1_001, sent: 1_001, number: counting(0x30, 16) },
  { name: "one that was signed earlier and comes later", after: 1_002, sent: 500, number: counting(0x40, 16) },
  { name: "a new one, when both of them are forgotten", after: 1_002 + CLOCK_WINDOW_MS, sent: 1_002 + CLOCK_WINDOW_MS, number: counting(0x50, 16) },
  { name: "the later one of the two again, after the clock went back once more", after: 1_003, sent: 1_001, number: counting(0x30, 16) },
];

/** Where another way to count than 8 bytes, big-endian, seals an event differently. */
const LATER_EVENTS = [255, 256, 65_536, 4_294_967_296];

const RIGHT_TARGETS = [
  "/app/v1/machine",
  "/a",
  `/${"a".repeat(511)}`,
  "/app/v1/sessions?limit=50&archived=true",
  "/a.b/..c/-_~",
  "/a%20b%2Fc",
  "/a?q=%2B%20%22%5B%5D%C3%BC",
  "/a?=&=",
];
const WRONG_TARGETS: [string, string][] = [
  ["", "a target begins with a slash"],
  ["a", "a target begins with a slash"],
  ["https://a.ts.net:7443/a", "a target is path and query, not a URL"],
  ["/", "a path has a segment"],
  ["/a/", "no segment is empty"],
  ["//a", "no segment is empty"],
  ["/a//b", "no segment is empty"],
  ["/a/./b", "no segment is . or .."],
  ["/a/..", "no segment is . or .."],
  ["/a/..?b=1", "no segment is . or .."],
  ["/a/%2E%2E/b", "a byte that needs no escape has none, or some parsers read .. here"],
  ["/a%41", "a byte that needs no escape has none"],
  ["/a%2fb", "an escape is in capitals"],
  ["/a%2", "an escape has two digits"],
  ["/a%zz", "an escape has two digits"],
  ["/a?", "a query is not empty"],
  ["/a?b?c", "a question mark in a query is %3F"],
  ["/a?b=c/d", "a slash in a query is %2F"],
  ["/a?b=c+d", "a plus is %2B and a space %20: a form reads + as a space"],
  ["/a?b=c:d", "every other character is escaped"],
  ["/a?b=c;d", "every other character is escaped: some proxies drop a query with a semicolon"],
  ["/a?b='x'", "every other character is escaped: encodeURIComponent and .urlQueryAllowed leave this one"],
  ["/a?b=(x)*!", "every other character is escaped: encodeURIComponent and .urlQueryAllowed leave these"],
  ["/a?b=$x,y", "every other character is escaped: .urlQueryAllowed leaves these"],
  ["/a?b=x@y", "every other character is escaped: .urlQueryAllowed leaves this one"],
  ["/a?b=[1]", "every other character is escaped: URLSession sends it escaped"],
  ['/a?b="<>\\^`{|}', "every other character is escaped: URLSession sends it escaped"],
  ["/a#b", "every other character is escaped"],
  ["/a:b", "every other character is escaped, in a path too"],
  ["/a@b", "every other character is escaped, in a path too: .urlPathAllowed leaves this one"],
  ["/a+b", "every other character is escaped, in a path too: .urlPathAllowed leaves this one"],
  ["/a=b&c", "& and = stand for themselves in a query only: .urlPathAllowed leaves them"],
  ["/a b", "every other character is escaped"],
  ["/a\n", "nothing is behind it"],
  ["/\u00fc", "a target is ASCII"],
  [`/${"a".repeat(512)}`, "a target has at most 512 bytes"],
];

const RIGHT_ADDRESSES = [
  ADDRESS,
  /** What a monadd in test mode has in app.json and in its links. */
  "https://monad-test.example:7443",
  "https://a:1",
  "https://a.b-c.d1:65535",
  "https://1.a--b.ts.net:7443",
  `https://${"a".repeat(63)}.b:7443`,
  `https://${"a.".repeat(126)}a:7443`,
];
const WRONG_ADDRESSES: [string, string][] = [
  ["http://a.ts.net:7443", "an address is https"],
  ["http://127.0.0.1:7332", "an address is https and names a host, in test mode too"],
  ["HTTPS://a.ts.net:7443", "an address is in lower case, https too"],
  ["https://a.ts.net", "an address names its port"],
  ["https://a.ts.net:", "an address names its port"],
  ["https://a.ts.net:0", "a port is 1 to 65535"],
  ["https://a.ts.net:65536", "a port is 1 to 65535"],
  ["https://a.ts.net:07443", "a port has no zero in front"],
  ["https://a.ts.net:443", "443, 8443 and 10000 are Funnel's"],
  ["https://a.ts.net:8443", "443, 8443 and 10000 are Funnel's"],
  ["https://a.ts.net:10000", "443, 8443 and 10000 are Funnel's"],
  ["https://a.ts.net:7443/", "nothing is behind the port"],
  ["https://a.ts.net:7443\n", "nothing is behind the port"],
  ["https://u@a.ts.net:7443", "a host is a-z, 0-9, . and -"],
  ["https://A.ts.net:7443", "a host is in lower case"],
  ["https://a_b.ts.net:7443", "a host is a-z, 0-9, . and -"],
  ["https://.ts.net:7443", "no label is empty"],
  ["https://a..net:7443", "no label is empty"],
  ["https://a.ts.net.:7443", "no label is empty"],
  ["https://.:7443", "no label is empty"],
  ["https://-a.ts.net:7443", "a label neither begins nor ends with -"],
  ["https://a-.ts.net:7443", "a label neither begins nor ends with -"],
  [`https://${"a".repeat(64)}.b:7443`, "a label has at most 63 characters"],
  [`https://${"a.".repeat(127)}a:7443`, "a host has at most 253 characters"],
  ["https://100.64.0.1:7443", "the last label begins with a letter: no IP address"],
  ["https://1:7443", "the last label begins with a letter: a parser makes 0.0.0.1 of it"],
  ["https://a.0x1:7443", "the last label begins with a letter: a parser reads a number"],
  ["https://[::1]:7443", "no IP address"],
  ["https://xn--a.ts.net:7443", "no label begins with xn--: parsers do not agree on them"],
];

/** Outside test mode a host is one of Tailscale's names. A test for "ts.net" alone lets others through. */
const RIGHT_TAILNET_ADDRESSES = [ADDRESS, "https://studio.example.ts.net:7443"];
const WRONG_TAILNET_ADDRESSES: [string, string][] = [
  ["https://monad-test.example:7443", "a host ends in .ts.net: only a Debug build takes others, for test mode"],
  ["https://studio.example.ts.net.example:7443", "a host ends in .ts.net"],
  ["https://studio.example-ts.net:7443", "a host ends in .ts.net, its first dot included"],
  ["https://studio.example.ts-net:7443", "a host ends in .ts.net, its second dot included"],
  ["https://studio.example.ts.net.:7443", "it is an address: no dot is at the end of the host"],
  ["https://studio.example.TS.NET:7443", "it is an address: its letters are lower case"],
  ["https://ts.net:7443", "something is before .ts.net"],
  ["https://studio.example.ts.net:443", "it is an address: 443, 8443 and 10000 are Funnel's"],
  ["https://studio.example.ts.net:7443\n", "it is an address: nothing is behind the port"],
];

const RIGHT_IDS = [
  MACHINE,
  DEVICE,
  "00000000-0000-0000-0000-000000000000",
  "ffffffff-ffff-ffff-ffff-ffffffffffff",
  DEVICE.replace("-7f80-9a1b-", "-0f80-ca1b-"),
];
const WRONG_IDS: [string, string][] = [
  ["", "an id has 36 characters"],
  [MACHINE.toUpperCase(), "an id is in lower case, as UUID().uuidString is not"],
  [MACHINE.replaceAll("-", ""), "an id has its four dashes"],
  [`{${MACHINE}}`, "an id has 36 characters"],
  [`${MACHINE}\n`, "an id has 36 characters and nothing behind them"],
  [MACHINE.replace("3f", "3g"), "an id is hex digits"],
  [MACHINE.replace("3", "\uff13"), "an id is ASCII"],
];

const spelled = (right: string[], wrong: [string, string][]) => ({ right, wrong: wrong.map(([value, reason]) => ({ value, reason })) });

/** The signature as DER, as OpenSSL and CryptoKit's derRepresentation write it. */
function derOf(proof: string): string {
  const integer = (part: Uint8Array): Buffer => {
    let from = 0;
    while (from < 31 && part[from] === 0) {
      from += 1;
    }
    const digits = Buffer.from(part.subarray(from));
    const value = (digits[0] as number) >= 0x80 ? Buffer.concat([Buffer.of(0), digits]) : digits;
    return Buffer.concat([Buffer.of(0x02, value.length), value]);
  };
  const raw = bytes(proof);
  const both = Buffer.concat([integer(raw.subarray(0, 32)), integer(raw.subarray(32))]);
  return toBase64Url(Buffer.concat([Buffer.of(0x30, both.length), both]));
}

const flipped = (text: string, index: number): string => {
  const raw = Uint8Array.from(bytes(text));
  const at = index < 0 ? raw.length + index : index;
  raw[at] = (raw[at] as number) ^ 1;
  return toBase64Url(raw);
};

export function proofVectors(sign: Signer) {
  const seals = REQUESTS.map(sealed);
  const sealOf = (name: string) => seals.find((s) => s.name === name) as (typeof seals)[number];

  // The approval key signs as before, over the body before it is sealed: a request that is signed and sealed again
  // carries the same nonce and signature.
  const approvals = REQUESTS.filter((plain) => plain.approved).map(({ name, method, target, machineId, deviceId, body }) => {
    const act = { method, target, machineId, subjectId: deviceId, nonce: APPROVAL_NONCE, bodySha256: sha256Hex(utf8(body)) };
    return { name, ...act, text: appSignedText(act), signature: sign(KEYS.approval, appSignedText(act)) };
  });

  const requests = REQUESTS.map(({ name, body: _body, oneOff, approved: _, ...fields }) => {
    const { sentBody } = sealOf(name);
    const approval = approvals.find((a) => a.name === name);
    const all = {
      ...fields,
      oneOffKey: testKey(oneOff).publicKey,
      approvalNonce: approval?.nonce ?? NO_APPROVAL,
      approvalSignature: approval?.signature ?? NO_APPROVAL,
      bodySha256: sha256Hex(bytes(sentBody)),
    };
    const text = requestProofText(all);
    return { name, ...all, sentBody, text, proof: sign(KEYS.request, text) };
  });
  const requestOf = (name: string) => requests.find((r) => r.name === name) as (typeof requests)[number];

  const answers = ANSWERS.map(({ name, body, asked, oneOff, ...fields }) => {
    const sentBody = body === "" ? "" : toBase64Url(sealAnswer(exchangeFor(oneOff), fields, utf8(body)));
    const text = answerProofText(fields, bytes(sentBody));
    return {
      name,
      asked,
      ...fields,
      body,
      ...middle(oneOff, answerSealText(fields)),
      sentBody,
      bodySha256: sha256Hex(bytes(sentBody)),
      text,
      proof: sign(KEYS.machineSign, text),
    };
  });

  const streamFields: StreamFields = { deviceId: DEVICE, door: DOOR, number: NUMBER, answerNumber: ANSWER_NUMBER };
  const streamText = streamProofText(streamFields);
  const streamProof = sign(KEYS.machineSign, streamText);
  const streamMiddle = middle("one-off 4", answerSealText({ ...streamFields, status: 200 }));
  const seal = streamSealer(exchangeFor("one-off 4"), streamFields);
  const streams = [
    {
      name: "a stream",
      ...streamFields,
      text: streamText,
      proof: streamProof,
      firstEvent: streamProofEvent({ door: DOOR, answer: ANSWER_NUMBER, proof: streamProof }),
      ...streamMiddle,
      events: STREAM_EVENTS.map((event, index) => ({ index, iv: toBase64Url(ivAt(streamMiddle.aesIv, index)), event, sent: seal(event) })),
      laterEvents: LATER_EVENTS.map((index) => {
        const event = ": keepalive\n\n";
        return { index, iv: toBase64Url(ivAt(streamMiddle.aesIv, index)), event, sent: `data: ${sealedAt(streamMiddle, event, index)}\n\n` };
      }),
    },
  ];

  const wrong =
    (of: string, refusedBy: Refusal) =>
    (name: string, change: Wrong["change"], reason: string): Wrong => ({ name, of, change, refusedBy, reason });

  const right = requestOf("with a body");
  const badForm = wrong(right.name, "form");
  const badProof = wrong(right.name, "proof");
  const badBody = wrong(right.name, "body");
  const percent = "a query with percent signs";
  const approved = requestOf("signed by the approval key too");
  const wrongRequests: Wrong[] = [
    badForm("a method in lower case", { method: "post" }, "a method is 1 to 16 capital letters"),
    badForm("a method of 17 letters", { method: "A".repeat(17) }, "a method is 1 to 16 capital letters"),
    badProof("another method", { method: "PATCH" }, "the method is signed"),
    badForm("a target without its slash", { target: right.target.slice(1) }, "a target begins with a slash"),
    badForm("a target with a line break", { target: "/app/v1/device\nGET" }, "a target is of the form in 'targets'"),
    badProof("a query added", { target: `${right.target}?x=1` }, "the query is signed"),
    wrong(percent, "proof")(
      "an escape decoded on the way",
      { target: "/app/v1/sessions?cursor=a%2Fb%2Fc%3D%25&limit=2" },
      "the target is signed as it was sent and is never decoded",
    ),
    wrong(percent, "form")(
      "an escape in small letters on the way",
      { target: "/app/v1/sessions?cursor=a%2fb%252Fc%3D%25&limit=2" },
      "a target is of the form in 'targets', and nobody repairs it",
    ),
    badForm("a slash doubled on the way", { target: `/${right.target}` }, "a target is of the form in 'targets', and nobody repairs it"),
    badForm("an address without its port", { address: "https://relay.tail0000ab.example.ts.net" }, "an address is of the form in 'addresses'"),
    badProof(
      "another address",
      { address: OTHER_ADDRESS },
      "the address is signed: a phone that a changed link sent to somebody who passes things on does not get through",
    ),
    badForm("a machine id in capitals", { machineId: MACHINE.toUpperCase() }, "an id is a UUID in lower case"),
    badProof("another machine", { machineId: OTHER_MACHINE }, "the machine is signed"),
    badForm("a device id with a line break behind it", { deviceId: `${DEVICE}\n` }, "an id has 36 characters and nothing behind them"),
    badForm("a device id with its dashes elsewhere", { deviceId: "019b2a4-c5d6e-7f80-9a1b-2c3d4e5f6a7b" }, "an id is a UUID: 8, 4, 4, 4 and 12 digits"),
    badProof("another device", { deviceId: OTHER_DEVICE }, "the device is signed"),
    badForm("no door where one is needed", { door: "-" }, "only GET /app/v1/machine and POST /app/v1/pair come without a door"),
    wrong("the first request of a pairing", "form")("a door where none belongs", { door: DOOR }, "POST /app/v1/pair always comes without a door"),
    badForm("a door of 15 bytes", { door: counting(0xa0, 15) }, "a door is 16 bytes"),
    badProof("another door", { door: OTHER_DOOR }, "the door is signed"),
    badForm("a time in seconds", { time: TIME.slice(0, 10) }, "a time has 13 digits"),
    badForm("a time of 14 digits", { time: `${TIME}0` }, "a time has 13 digits"),
    badForm("a time that begins with a zero", { time: `0${TIME.slice(1)}` }, "a time has 13 digits, the first of them not 0"),
    badProof("a millisecond later", { time: "1798000000001" }, "the time is signed"),
    badForm("a number of 32 bytes", { number: counting(0x00, 32) }, "a number is 16 bytes"),
    badForm(
      "a number written another way",
      { number: `${NUMBER.slice(0, -1)}x` },
      "the last character has bits behind the 16 bytes: a decoder that ignores them would take two spellings for one number",
    ),
    badForm(
      "a number with + and /",
      { number: Buffer.from(bytes(counting(0xf0, 16))).toString("base64").slice(0, 22) },
      "base64url has - and _ in their place: this would be another spelling of one number",
    ),
    badProof("another number", { number: OTHER_NUMBER }, "the number is signed"),
    badForm("a compressed one-off key", { oneOffKey: compressed(right.oneOffKey).toString("base64url") }, "the one-off key is 65 bytes that begin with 4"),
    badForm("a one-off key that is no point of the curve", { oneOffKey: flipped(right.oneOffKey, 64) }, "the one-off key must be on the curve"),
    badProof("somebody else's one-off key", { oneOffKey: KEYS.other.publicKey }, "the one-off key is signed, or the answer would be sealed to somebody else"),
    wrong(approved.name, "form")("an approval without its nonce", { approvalNonce: "-" }, "Monad-Nonce and Monad-Signature come together"),
    wrong(approved.name, "form")("an approval without its signature", { approvalSignature: "-" }, "Monad-Nonce and Monad-Signature come together"),
    ...[31, 33].map((count) =>
      wrong(approved.name, "form")(`an approval's nonce of ${count} bytes`, { approvalNonce: counting(0x60, count) }, "an approval's nonce is 32 bytes"),
    ),
    wrong(approved.name, "form")(
      "an approval's nonce with a line feed behind it",
      { approvalNonce: `${APPROVAL_NONCE}\n` },
      "nothing is behind it: a decoder that skips a line feed would take two spellings for one nonce",
    ),
    wrong(approved.name, "form")(
      "an approval's signature of 63 bytes",
      { approvalSignature: toBase64Url(bytes(approved.approvalSignature).subarray(0, 63)) },
      "a signature is 64 bytes: r, then s",
    ),
    wrong(approved.name, "form")(
      "an approval's signature in DER",
      { approvalSignature: derOf(approved.approvalSignature) },
      "a signature is 64 bytes: r, then s",
    ),
    wrong(approved.name, "form")(
      "an approval's signature with a line feed behind it",
      { approvalSignature: `${approved.approvalSignature}\n` },
      "nothing is behind it: a decoder that skips a line feed would take two spellings for one signature",
    ),
    wrong(approved.name, "proof")("another nonce of the approval", { approvalNonce: SECRET }, "the approval's nonce is signed"),
    wrong(approved.name, "proof")(
      "another signature of the approval",
      { approvalSignature: counting(0x00, 64) },
      "the approval's signature is signed",
    ),
    wrong(approved.name, "proof")(
      "an approval taken off on the way",
      { approvalNonce: "-", approvalSignature: "-" },
      "that there is an approval is signed",
    ),
    badForm("a hash in capitals", { bodySha256: right.bodySha256.toUpperCase() }, "the body's hash is 64 hex digits in lower case"),
    badProof("another hash", { bodySha256: sha256Hex(new Uint8Array(0)) }, "the body's hash is signed"),
    badBody("another body", { sentBody: flipped(right.sentBody, 5) }, "the proof covers Monad-Body, and the body has to be the one that it names"),
    badBody("no body", { sentBody: "" }, "the proof covers Monad-Body, and the body has to be the one that it names"),
    wrong("a POST with an empty body", "body")(
      "a body where there was none",
      { sentBody: toBase64Url(utf8("{}")) },
      "that there is no body is signed as well",
    ),
    badProof(
      "another body with its own hash",
      { sentBody: flipped(right.sentBody, 5), bodySha256: sha256Hex(bytes(flipped(right.sentBody, 5))) },
      "the body's hash is signed",
    ),
    badForm("a signature of 63 bytes", { proof: toBase64Url(bytes(right.proof).subarray(0, 63)) }, "a signature is 64 bytes: r, then s"),
    badForm("a signature in DER", { proof: derOf(right.proof) }, "a signature is 64 bytes: r, then s"),
    badForm("a signature with padding", { proof: `${right.proof}==` }, "base64url has no padding here"),
    badProof("a signature by the approval key", { proof: sign(KEYS.approval, right.text) }, "only the request key signs a request"),
    badProof(
      "the request key's signature under the approval key's name",
      {
        proof: sign(
          KEYS.request,
          appSignedText({
            method: right.method,
            target: right.target,
            machineId: right.machineId,
            subjectId: right.deviceId,
            nonce: SECRET,
            bodySha256: right.bodySha256,
          }),
        ),
      },
      `the first line is ${REQUEST_PROOF_DOMAIN}`,
    ),
  ];

  const badApproval = wrong(approved.name, "proof");
  const wrongApprovals: Wrong[] = [
    badApproval("the hash of the sealed body", { bodySha256: approved.bodySha256 }, "the approval key signs the body before it is sealed"),
    badApproval(
      "a signature by the request key",
      { signature: sign(KEYS.request, (approvals[0] as (typeof approvals)[number]).text) },
      "only the approval key approves",
    ),
  ];

  const answer = answers[0] as (typeof answers)[number];
  const badAnswerForm = wrong(answer.name, "form");
  const badAnswer = wrong(answer.name, "proof");
  const wrongAnswers: Wrong[] = [
    badAnswerForm("a device id in capitals", { deviceId: DEVICE.toUpperCase() }, "an id is a UUID in lower case"),
    badAnswer("an answer to another device", { deviceId: OTHER_DEVICE }, "the device is signed: another phone's answer to the same number is not this one's"),
    badAnswerForm("no door", { door: "-" }, "every signed answer names its door"),
    badAnswer("another door", { door: OTHER_DOOR }, "the door is signed"),
    badAnswerForm("a number of 15 bytes", { number: counting(0x00, 15) }, "a number is 16 bytes"),
    badAnswer("an answer to another request", { number: OTHER_NUMBER }, "the request's number is signed"),
    badAnswerForm("an answer's number of 17 bytes", { answerNumber: counting(0x80, 17) }, "an answer's number is 16 bytes"),
    badAnswer("another number of the answer", { answerNumber: OTHER_ANSWER_NUMBER }, "the answer's number is signed"),
    badAnswerForm("a status that is none", { status: 99 }, "a status is 200 to 299 or 400 to 599"),
    badAnswerForm("a status above them all", { status: 600 }, "a status is 200 to 299 or 400 to 599"),
    badAnswerForm("a redirect", { status: 307 }, "monadd redirects nobody"),
    badAnswerForm("the last status before 200", { status: 199 }, "a status is 200 to 299 or 400 to 599"),
    badAnswerForm("the first status behind 299", { status: 300 }, "monadd redirects nobody"),
    badAnswerForm("a redirect for good", { status: 308 }, "monadd redirects nobody"),
    badAnswerForm("the last status before 400", { status: 399 }, "a status is 200 to 299 or 400 to 599"),
    badAnswer("another status", { status: 201 }, "the status is signed"),
    badAnswer("another body", { sentBody: flipped(answer.sentBody, 0) }, "the body is signed, as it was sent"),
    badAnswer("a body that is not sealed", { sentBody: toBase64Url(utf8(answer.body)) }, "the body is signed as it was sent, so sealed"),
    badAnswerForm("a signature in DER", { proof: derOf(answer.proof) }, "a signature is 64 bytes: r, then s"),
    badAnswer("a signature by somebody else", { proof: sign(KEYS.other, answer.text) }, "only the machine's sign key signs an answer"),
    badAnswer("a signature by the machine's agree key", { proof: sign(KEYS.machineAgree, answer.text) }, "only the machine's sign key signs an answer"),
    wrong("204", "proof")("a stream's proof for an empty answer", { status: 200, proof: streamProof }, "the last line of a stream's proof is the word stream"),
  ];

  const emptyAnswer = answerProofText({ ...streamFields, status: 200 }, new Uint8Array(0));
  const badStreamForm = wrong("a stream", "form");
  const badStream = wrong("a stream", "proof");
  const wrongStreams: Wrong[] = [
    badStreamForm("a device id that is none", { deviceId: "device" }, "an id is a UUID in lower case"),
    badStream("a stream of another device", { deviceId: OTHER_DEVICE }, "the device is signed"),
    badStreamForm("no door", { door: "-" }, "every proof names its door"),
    badStream("another door", { door: OTHER_DOOR }, "the door is signed"),
    badStreamForm("a number with padding", { number: `${NUMBER}==` }, "base64url has no padding here"),
    badStream("the answer to another request", { number: OTHER_NUMBER }, "the request's number is signed"),
    badStreamForm("no number of its own", { answerNumber: "" }, "a stream has a number of its own, 16 bytes"),
    badStream("another number of its own", { answerNumber: OTHER_ANSWER_NUMBER }, "the stream's own number is signed"),
    badStreamForm("a signature of 65 bytes", { proof: toBase64Url(new Uint8Array([...bytes(streamProof), 0])) }, "a signature is 64 bytes: r, then s"),
    badStream("the proof of an empty answer", { proof: sign(KEYS.machineSign, emptyAnswer) }, "the last line of a stream's proof is the word stream"),
  ];

  const [stream] = streams as [(typeof streams)[number]];
  const first = stream.firstEvent;
  const json = JSON.stringify({ door: DOOR, answer: ANSWER_NUMBER, proof: streamProof });
  const wrongFirstEvents = (
    [
      ["another name", first.replace("event: proof", "event: hello"), "the first event is proof"],
      ["no name", first.slice(first.indexOf("data")), "the first event is proof"],
      ["an id", `id: 1\n${first}`, "it has two lines, event and data"],
      ["a comment before it", `: keepalive\n\n${first}`, "nothing comes before it"],
      ["a byte order mark before it", `\ufeff${first}`, "it is these bytes and no others: some ways to make a string of bytes drop the mark"],
      ["a retry behind it", first.replace("}\n\n", "}\nretry: 1\n\n"), "it has two lines, event and data"],
      ["CR LF", first.replaceAll("\n", "\r\n"), "a line ends with one line feed"],
      ["no space behind the colon", first.replace("data: ", "data:"), "it is these bytes and no others"],
      ["a fourth field", `event: proof\ndata: ${JSON.stringify({ door: DOOR, answer: ANSWER_NUMBER, proof: streamProof, note: "x" })}\n\n`, "its data has three fields"],
      ["two fields", first.replace(`"answer":"${ANSWER_NUMBER}",`, ""), "its data has three fields"],
      ["another order", `event: proof\ndata: ${JSON.stringify({ answer: ANSWER_NUMBER, door: DOOR, proof: streamProof })}\n\n`, "the order is door, answer, proof"],
      ["white space in the data", first.replace(json, json.replaceAll(":", ": ")), "it is these bytes and no others"],
      ["a door that is none", first.replace(DOOR, "-".repeat(22)), "a door is 16 bytes in their one spelling"],
      ["no empty line behind it", first.slice(0, -1), "an event ends with an empty line"],
      ["text behind it", `${first}: keepalive\n\n`, "nothing is behind its empty line: what comes there is another event, and sealed"],
    ] as const
  ).map(([name, event, reason]) => ({ name, event, reason }));

  const sent = stream.events.map((e) => e.sent) as [string, string, string];
  const foreign = streamSealer(exchangeFor("one-off 4"), { ...streamFields, answerNumber: OTHER_ANSWER_NUMBER });
  const wrongStreamEvents = [
    { name: "one left out", sent: [sent[0], sent[2]], opens: 1, reason: "each event has its place in the count" },
    { name: "the first left out", sent: [sent[1]], opens: 0, reason: "the count begins with 0" },
    { name: "two the other way round", sent: [sent[0], sent[2], sent[1]], opens: 1, reason: "after one that does not open, nothing opens" },
    { name: "one twice", sent: [sent[0], sent[0], sent[1]], opens: 1, reason: "each event has its place in the count" },
    { name: "one in clear between them", sent: [sent[0], 'event: question\ndata: {"title":"invented"}\n\n', sent[1]], opens: 1, reason: "nothing in clear comes after the proof" },
    {
      name: "one replaced, and then the one behind it",
      sent: [sent[0], 'data: aW52ZW50ZWQgYW5kIG5vdCBzZWFsZWQ\n\n', sent[2]],
      opens: 1,
      reason: "the last one is in its place, and does not count: the phone ended the stream at the one before",
    },
    { name: "one of another stream of the same request", sent: [foreign(STREAM_EVENTS[0] as string)], opens: 0, reason: "the stream's own number is in the keys" },
    { name: "a changed byte", sent: [`data: ${flipped(sent[0].slice(6, -2), 3)}\n\n`], opens: 0, reason: "the tag covers every byte" },
    {
      name: "a byte order mark before one",
      sent: [sent[0], `\ufeff${sent[1]}`],
      opens: 1,
      reason: "a sealed event has these bytes and no others: some ways to make a string of bytes drop the mark",
    },
    { name: "an id in clear", sent: [`id: 1\n${sent[0]}`], opens: 0, reason: "a sealed event is one data line and an empty line" },
    { name: "an id in clear behind it", sent: [sent[0].replace("\n\n", "\nid: 9\n\n")], opens: 0, reason: "a sealed event is one data line and an empty line" },
    ...(
      [
        ["a comment between them", ": x\n\n"],
        ["an id alone between them", "id: 9\n\n"],
        ["a retry alone between them", "retry: 1\n\n"],
        ["an empty line more between them", "\n\n"],
      ] as const
    ).map(([name, piece]) => ({
      name,
      sent: [sent[0], piece, sent[1]],
      opens: 1,
      reason: "whatever stands between two empty lines is a sealed event or ends the stream: a reader of events would skip it, and keep an id",
    })),
    { name: "one line feed behind it", sent: [sent[0].slice(0, -1)], opens: 0, reason: "an event ends with an empty line" },
    { name: "no space behind the colon", sent: [sent[0].replace("data: ", "data:")], opens: 0, reason: "a sealed event has these bytes and no others" },
    // As long as "data: ", so that what is sealed stands where it belongs: only a look at these six bytes refuses them.
    ...(
      [
        ["an id", "id: 1\n"],
        ["a comment", ": abcd"],
        ["a capital letter", "Data: "],
        ["a tab for the space", "data:\t"],
      ] as const
    ).map(([name, six]) => ({
      name: `${name} in its first six bytes`,
      sent: [sent[0], `${six}${sent[1].slice(six.length)}`, sent[2]],
      opens: 1,
      reason: "a sealed event begins with 'data: ' to the byte: what is sealed behind these six is right and in its place",
    })),
    { name: "padding", sent: [sent[0], sent[1].replace("\n\n", "=\n\n")], opens: 1, reason: "base64url has no padding here" },
    { name: "a right seal of nothing", sent: [`data: ${sealedAt(streamMiddle, "")}\n\n`], opens: 0, reason: "an event holds something" },
    { name: "a line break of two bytes", sent: [sent[0].replaceAll("\n", "\r\n")], opens: 0, reason: "a line ends with one line feed" },
  ];

  const badSeal = wrong("with a body", "seal");
  const wrongSeals: Wrong[] = [
    badSeal("another method", { method: "PATCH" }, "the seal is bound to the method"),
    badSeal("another target", { target: "/app/v1/sessions" }, "the seal is bound to the target"),
    badSeal("another address", { address: OTHER_ADDRESS }, "the seal is bound to the address: a pairing over a changed link does not open"),
    badSeal("another machine", { machineId: OTHER_MACHINE }, "the seal is bound to the machine"),
    badSeal("another device", { deviceId: OTHER_DEVICE }, "the seal is bound to the device: nobody can send it on as their own"),
    badSeal("another door", { door: OTHER_DOOR }, "the seal is bound to the door: signing again means sealing again"),
    badSeal("another time", { time: "1798000000001" }, "the seal is bound to the time"),
    badSeal("another number", { number: OTHER_NUMBER }, "the seal is bound to the number"),
    badSeal("another one-off key", { oneOffKey: KEYS.other.publicKey }, "the one-off key makes the AES key"),
    badSeal("a changed byte", { sentBody: flipped(right.sentBody, 0) }, "the tag covers every byte"),
    badSeal("a changed tag", { sentBody: flipped(right.sentBody, -1) }, "the tag is 16 bytes and all of them count"),
    badSeal("a byte missing at the end", { sentBody: toBase64Url(bytes(right.sentBody).subarray(0, -1)) }, "the tag is the last 16 bytes"),
    badSeal("only a tag", { sentBody: toBase64Url(bytes(right.sentBody).subarray(0, 16)) }, "a sealed body holds at least one byte, so it has at least 17"),
    badSeal("a right seal of nothing", { sentBody: sealedAt(sealOf("with a body"), "") }, "a sealed body holds at least one byte: without a body nothing is sent"),
    badSeal("a body that is not sealed", { sentBody: toBase64Url(utf8(sealOf("with a body").body)) }, "no body goes in clear"),
  ];
  const badAnswerSeal = wrong(answer.name, "seal");
  const wrongAnswerSeals: Wrong[] = [
    badAnswerSeal("another device", { deviceId: OTHER_DEVICE }, "the seal is bound to the device"),
    badAnswerSeal("another door", { door: OTHER_DOOR }, "the seal is bound to the door"),
    badAnswerSeal("another request", { number: OTHER_NUMBER }, "the seal is bound to the request's number"),
    badAnswerSeal("another answer to the same request", { answerNumber: OTHER_ANSWER_NUMBER }, "the seal is bound to the answer's number"),
    badAnswerSeal("another status", { status: 201 }, "the seal is bound to the status"),
    badAnswerSeal("another one-off key", { oneOffKey: KEYS.other.publicKey }, "an answer is for the phone that has the one-off key"),
    badAnswerSeal("a changed byte", { sentBody: flipped(answer.sentBody, 0) }, "the tag covers every byte"),
    badAnswerSeal("a right seal of nothing", { sentBody: sealedAt(answer, "") }, "a sealed body holds at least one byte: an empty answer is sent empty"),
    badAnswerSeal(
      "the request's own body sent back",
      { sentBody: right.sentBody },
      `the first line of an answer's seal is ${ANSWER_SEAL_DOMAIN}, so the two ways have different keys`,
    ),
  ];

  const keys: PairingKeys = {
    approvalKey: KEYS.approval.publicKey,
    requestKey: KEYS.request.publicKey,
    signKey: KEYS.machineSign.publicKey,
    agreeKey: KEYS.machineAgree.publicKey,
  };
  const fields: ProofPairingLink = {
    address: ADDRESS,
    pairingId: PAIRING,
    secret: SECRET,
    machineId: MACHINE,
    signKey: keys.signKey,
    agreeKey: keys.agreeKey,
  };
  const link = proofPairingLink(fields);
  const k = compressed(keys.signKey).toString("base64url");
  const a = compressed(keys.agreeKey).toString("base64url");
  const noPoint = Buffer.concat([Buffer.of(2), Buffer.alloc(31), Buffer.of(1)]).toString("base64url");
  const wrongLinks = (
    [
      ["the link of before", link.replace("://v2?", "://v1?"), "a link with the machine's keys is v2"],
      ["its beginning in capitals", link.replace("monad-pair", "MONAD-PAIR"), "a link has one spelling"],
      ["an address without TLS", link.replace("https://", "http://"), "an address is https"],
      ["an address on a port of Funnel", link.replace(":7443", ":8443"), "443, 8443 and 10000 are Funnel's"],
      ["an address without a port", link.replace(":7443", ""), "an address names its port"],
      ["an address that is percent-encoded", link.replace("https://", "https%3A%2F%2F"), "nothing in a link is percent-encoded"],
      ["a pairing id in capitals", link.replace(PAIRING, PAIRING.toUpperCase()), "an id is a UUID in lower case"],
      ["a secret of 31 bytes", link.replace(SECRET, counting(0x20, 31)), "a secret is 32 bytes"],
      ["a machine id too short", link.replace(MACHINE, MACHINE.slice(1)), "an id has 36 characters"],
      ["a sign key that is no point of the curve", link.replace(k, noPoint), "no point of P-256 has this x"],
      ["an agree key that is not compressed", link.replace(a, keys.agreeKey), "a key in a link is 33 bytes that begin with 2 or 3"],
      ["one key for both", link.replace(a, k), "the machine has two keys"],
      ["without the agree key", link.replace(`&a=${a}`, ""), "each of the six fields is there"],
      ["a field twice", `${link}&u=https://other.tail0000ab.example.ts.net:7443`, "each field is there once"],
      ["another order", link.replace(`k=${k}&a=${a}`, `a=${a}&k=${k}`), "the order is u, p, s, m, k, a"],
      ["a space before it", ` ${link}`, "nothing comes before a link or behind it; what a person pastes is trimmed first"],
      ["a line break behind it", `${link}\n`, "nothing comes before a link or behind it; what a person pastes is trimmed first"],
    ] as const
  ).map(([name, text, reason]) => ({ name, link: text, reason }));

  const commits = [
    { name: "the pairing of the link", reveal: REVEAL, commit: pairingCommit(REVEAL) },
    { name: "a reveal of zeros", reveal: toBase64Url(new Uint8Array(32)), commit: pairingCommit(toBase64Url(new Uint8Array(32))) },
  ];
  const [{ commit }] = commits as [(typeof commits)[number]];
  const hashOf = (...parts: (string | Uint8Array)[]) => sha256Hex(Buffer.concat(parts.map((part) => (typeof part === "string" ? utf8(part) : part))));
  const badCommitForm = wrong("the pairing of the link", "form");
  const badCommit = wrong("the pairing of the link", "commit");
  const zero = Uint8Array.of(0);
  const wrongCommits: Wrong[] = [
    badCommitForm("a reveal of 31 bytes", { reveal: counting(0xd0, 31) }, "a reveal is 32 bytes"),
    badCommitForm("a reveal with padding", { reveal: `${REVEAL}=` }, "base64url has no padding here"),
    badCommitForm("a commit in capitals", { commit: commit.toUpperCase() }, "a commit is 64 hex digits in lower case"),
    badCommitForm("a commit in base64url", { commit: Buffer.from(commit, "hex").toString("base64url") }, "a commit is 64 hex digits in lower case"),
    badCommit("another reveal", { reveal: flipped(REVEAL, -1) }, "the phone fixed its number with the commit"),
    badCommit("monadd's number sent back", { reveal: RANDOM }, "the phone fixed its number with the commit"),
    badCommit("the hash of the reveal alone", { commit: hashOf(bytes(REVEAL)) }, `the hash begins with ${PAIRING_COMMIT_DOMAIN} and a zero byte`),
    badCommit("without the zero byte", { commit: hashOf(PAIRING_COMMIT_DOMAIN, bytes(REVEAL)) }, "a zero byte is between the two"),
    badCommit("the hash of the reveal's text", { commit: hashOf(PAIRING_COMMIT_DOMAIN, zero, REVEAL) }, "the hash is made of the 32 bytes and not of their 43 characters"),
  ];

  const pairing: PairingDigitsFields = { secret: SECRET, ...keys, reveal: REVEAL, random: RANDOM };
  const digitsOf = (name: string, change: Partial<PairingDigitsFields>) => {
    const parts = { ...pairing, ...change };
    return { name, ...parts, digits: proofPairingDigits(parts), done: proofPairingDoneDigits(parts) };
  };
  const other = KEYS.other.publicKey;
  const digits = [
    digitsOf("the pairing of the link", {}),
    digitsOf("digits that begin with a zero", { secret: LEADING_ZERO_SECRET }),
    digitsOf("another secret", { secret: counting(0x40, 32) }),
    digitsOf("another approval key", { approvalKey: other }),
    digitsOf("another request key", { requestKey: other }),
    digitsOf("another sign key", { signKey: other }),
    digitsOf("another agree key", { agreeKey: other }),
    digitsOf("another number of the phone", { reveal: flipped(REVEAL, -1) }),
    digitsOf("another number of monadd", { random: flipped(RANDOM, -1) }),
    digitsOf("the phone's keys the other way round", { approvalKey: keys.requestKey, requestKey: keys.approvalKey }),
    digitsOf("the machine's keys the other way round", { signKey: keys.agreeKey, agreeKey: keys.signKey }),
    digitsOf("the two numbers the other way round", { reveal: RANDOM, random: REVEAL }),
  ];
  const badDigits = wrong("the pairing of the link", "form");
  const wrongDigits: Wrong[] = [
    badDigits("a secret of 31 bytes", { secret: counting(0x20, 31) }, "a secret is 32 bytes"),
    badDigits("an approval key that is no point of the curve", { approvalKey: flipped(keys.approvalKey, 64) }, "a key is a point of P-256"),
    badDigits("a compressed request key", { requestKey: compressed(keys.requestKey).toString("base64url") }, "the digits take every key as 65 bytes"),
    badDigits("a sign key without its first byte", { signKey: toBase64Url(bytes(keys.signKey).subarray(1)) }, "the digits take every key as 65 bytes that begin with 4"),
    badDigits("one of the machine's keys in two places", { agreeKey: keys.signKey }, "the four keys are four"),
    badDigits("one of the machine's keys for the phone's", { approvalKey: keys.agreeKey }, "the four keys are four"),
    badDigits("the machine's other key for the phone's", { approvalKey: keys.signKey }, "the four keys are four"),
    badDigits("the phone's two keys the same", { approvalKey: keys.requestKey }, "the four keys are four"),
    badDigits("the sign key for the request key", { requestKey: keys.signKey }, "the four keys are four"),
    badDigits("the agree key for the request key", { requestKey: keys.agreeKey }, "the four keys are four"),
    badDigits("a number of the phone of 33 bytes", { reveal: counting(0xd0, 33) }, "the phone's number is 32 bytes"),
    badDigits("no number of the phone", { reveal: "" }, "the phone's number is 32 bytes"),
    badDigits("a number of monadd of 16 bytes", { random: counting(0xb0, 16) }, "monadd's number is 32 bytes"),
    badDigits("no number of monadd", { random: "" }, "monadd's number is 32 bytes"),
  ];
  const wrongDone: Wrong[] = [
    wrong("the pairing of the link", "done")(
      "the last four of the six digits",
      { done: (digits[0] as (typeof digits)[number]).digits.slice(-4) },
      `the hash of the four begins with ${PROOF_DONE_DIGITS_DOMAIN}: behind ${PROOF_DIGITS_DOMAIN} they would be these, which the phone shows itself`,
    ),
  ];

  const now = Number(TIME);
  const window = [
    ...[0, -CLOCK_WINDOW_MS, -CLOCK_WINDOW_MS - 1, CLOCK_WINDOW_MS, CLOCK_WINDOW_MS + 1].map((off) => String(now + off)),
    ...[`${TIME}\n`, "179800000e+04", ` ${TIME.slice(1)}`, TIME.slice(0, 12), ""],
  ].map((time) => ({ now, time, fits: timeFits(time, now) }));
  const remembered = new RequestNumbers();
  const numbers = NUMBER_STEPS.map(({ name, after, sent: at, number }) => {
    const step = { now: now + after, time: String(now + at), number };
    return { name, ...step, refused: remembered.take(step.time, step.number, step.now) ?? null };
  });
  const doors = [
    { asked: DOOR, answered: DOOR },
    { asked: DOOR, answered: OTHER_DOOR },
    { asked: DOOR, answered: OTHER_DOOR, code: "door_changed" },
    { asked: DOOR, answered: DOOR, code: "door_changed" },
    { asked: DOOR, answered: DOOR, code: "device_revoked" },
    { asked: DOOR, answered: OTHER_DOOR, code: "device_revoked" },
    { asked: DOOR, answered: OTHER_DOOR, code: "login_refused" },
    { asked: DOOR, answered: OTHER_DOOR, code: "clock_differs" },
    { asked: "-", answered: DOOR },
    { asked: "-", answered: DOOR, code: "clock_differs" },
    { asked: "-", answered: DOOR, code: "door_changed" },
    { asked: "-", answered: "-" },
    { asked: DOOR, answered: "-", code: "door_changed" },
    { asked: DOOR, answered: `${OTHER_DOOR}\n`, code: "door_changed" },
    { asked: "", answered: OTHER_DOOR, code: "door_changed" },
  ].map((c) => ({ ...c, fits: answerDoorFits(c.asked, c.answered, c.code) }));

  return {
    note: "Both sides of decision record 0014, 'Proof on both sides'; packages/protocol/test/proof-vectors.ts makes them. A wrong example is the right one named in 'of' with the fields of 'change' put in place, and nothing else changed. 'form': the text, link or digits cannot be made from it, or the signature is not 64 bytes in base64url, and both sides refuse it before they check anything. 'proof': its text can be made and the signature does not fit it. 'body': the signature fits, and the SHA-256 of the body that was sent is not the one in Monad-Body. 'seal': it does not open, with the shared secret and salt that belong to its oneOffKey. 'commit': both have their form, and the commit is not the one of this reveal. 'done': four digits, and not the ones of this pairing. In 'digits', 'digits' are the six that the phone shows and 'done' the four that the computer shows after them, made of the same parts; from a wrong one of 'wrongDigits' neither can be made. 'tailnetAddresses' are the addresses that a link may have outside test mode; a link with another one reads all the same, and only a Debug build of the app takes it. 'numbers' and 'wrongStreamEvents' are sequences: one after the other, to one memory and one stream; the latter are of the stream in 'streams', 'opens' says how many open before one does not, after which none does, and 'sent' put together is what comes over the wire. 'laterEvents' are of the same stream, each in the place that 'index' says, for the 8 bytes of the count. Bytes are base64url without padding; body and event are UTF-8. Two wrong examples begin with a byte order mark (U+FEFF): read this file with something that keeps it, as JSONDecoder does and JSONSerialization does not. Signatures are randomized, so a client verifies them and does not compare.",
    testKeys: {
      note: "The private keys were made for these examples, from the words 'monad test key: ' and a label, and are used nowhere else. Never use one for anything but a test. Private: the 32 bytes of the scalar; public: X9.63 uncompressed. The one-off private keys below are made the same way.",
      ...KEYS,
    },
    headers: {
      device: "Monad-Device",
      door: "Monad-Door",
      time: "Monad-Time",
      number: "Monad-Number",
      oneOffKey: "Monad-Key",
      bodySha256: "Monad-Body",
      proof: "Monad-Proof",
      approvalNonce: "Monad-Nonce",
      approvalSignature: "Monad-Signature",
      answerNumber: "Monad-Answer",
    },
    domains: {
      request: REQUEST_PROOF_DOMAIN,
      answer: ANSWER_PROOF_DOMAIN,
      requestSeal: REQUEST_SEAL_DOMAIN,
      answerSeal: ANSWER_SEAL_DOMAIN,
      commit: PAIRING_COMMIT_DOMAIN,
      digits: PROOF_DIGITS_DOMAIN,
      done: PROOF_DONE_DIGITS_DOMAIN,
    },
    limits: {
      note: "What the phone reads at most before it gives up, in bytes: of an answer's body and of one event of a stream before they are sealed, then as they come. An event is counted from 'data: ' to its empty line, that included; the first event of a stream always has exactly this length.",
      plain: ANSWER_MAX_BYTES,
      sealedAnswer: ANSWER_MAX_BYTES + 16,
      sealedEvent: "data: ".length + Math.ceil(((ANSWER_MAX_BYTES + 16) * 4) / 3) + "\n\n".length,
      firstEvent: stream.firstEvent.length,
    },
    targets: spelled(RIGHT_TARGETS, WRONG_TARGETS),
    addresses: spelled(RIGHT_ADDRESSES, WRONG_ADDRESSES),
    tailnetAddresses: spelled(RIGHT_TAILNET_ADDRESSES, WRONG_TAILNET_ADDRESSES),
    ids: spelled(RIGHT_IDS, WRONG_IDS),
    requests,
    wrongRequests,
    window,
    numbers,
    seals: seals.filter((s) => s.body !== ""),
    wrongSeals,
    approvals,
    wrongApprovals,
    answers,
    wrongAnswers,
    wrongAnswerSeals,
    doors,
    streams,
    wrongStreams,
    wrongFirstEvents,
    wrongStreamEvents,
    links: [{ name: "a real one, its host of 60 characters", link, ...fields }],
    wrongLinks,
    commits,
    wrongCommits,
    digits,
    wrongDigits,
    wrongDone,
  };
}

function compressed(publicKey: string): Buffer {
  const raw = bytes(publicKey);
  return Buffer.concat([Buffer.of(2 + ((raw[64] as number) & 1)), raw.subarray(1, 33)]);
}

/** Signatures in the file, found again by who made them and over what. */
export function signerFromFile(file: unknown, otherwise: Signer): Signer {
  const found = new Set<string>();
  JSON.stringify(file, (name, value) => {
    if ((name === "proof" || name === "signature") && typeof value === "string") {
      found.add(value);
    }
    return value;
  });
  return (key, text) => [...found].find((proof) => proofFits(key.publicKey, text, proof)) ?? otherwise(key, text);
}

/** The file with this proof part: what stands before it stays as it is, to the byte. */
export function withProof(file: string, proof: ReturnType<typeof proofVectors>): string {
  const before = file.replace(/,\n {2}"proof": \{\n[\s\S]*$|\n\}\n$/, "");
  const made = JSON.stringify(proof, null, 2)
    .replace(/[\u0080-\uffff]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`)
    .replaceAll("\n", "\n  ");
  return `${before},\n  "proof": ${made}\n}\n`;
}

if (import.meta.main) {
  const file = readFileSync(VECTORS_FILE, "utf8");
  const signer = signerFromFile(JSON.parse(file).proof, (key, text) => signProof(privateKeyObject(key), text));
  writeFileSync(VECTORS_FILE, withProof(file, proofVectors(signer)));
}
